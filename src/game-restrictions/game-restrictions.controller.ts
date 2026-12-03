import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { UpdateGameRestrictionsDto } from './dto/update-game-restrictions.dto';
import { GameRestrictionsService } from './game-restrictions.service';
import {
  GameRestrictionsEventsResult,
  GameRestrictionsMutationResult,
  GameRestrictionsOverview
} from './game-restrictions.types';

@Controller('admin/game-restrictions')
@Roles(...STAFF_ROLES)
export class GameRestrictionsController {
  constructor(private readonly service: GameRestrictionsService) {}

  @Get()
  @Permissions('game-restrictions:read')
  overview(): Promise<GameRestrictionsOverview> {
    return this.service.overview();
  }

  @Get('events')
  @Permissions('game-restrictions:read')
  events(
    @Query('before') before?: string,
    @Query('limit') limit?: string
  ): Promise<GameRestrictionsEventsResult> {
    return this.service.listEvents({
      before,
      limit: limit === undefined || limit === '' ? undefined : Number(limit)
    });
  }

  @Put()
  @Permissions('game-restrictions:write')
  update(
    @Body() dto: UpdateGameRestrictionsDto,
    @CurrentUser() user?: RequestUser
  ): Promise<GameRestrictionsMutationResult> {
    return this.service.save(dto, user);
  }
}
