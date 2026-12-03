import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { ResetTrainingRestrictionDto } from './dto/reset-training-restriction.dto';
import { SetTrainingRestrictionDto } from './dto/set-training-restriction.dto';
import {
  TrainingRestrictionEventsResult,
  TrainingRestrictionsService,
  TrainingRestrictionMutationResult
} from './training-restrictions.service';
import { TrainingRestrictionsOverview } from './training-restrictions.types';

@Controller('admin/training-restrictions')
@Roles(...STAFF_ROLES)
export class TrainingRestrictionsController {
  constructor(private readonly service: TrainingRestrictionsService) {}

  @Get()
  @Permissions('training-restrictions:read')
  overview(): Promise<TrainingRestrictionsOverview> {
    return this.service.overview();
  }

  @Get('events')
  @Permissions('training-restrictions:read')
  events(
    @Query('typeId') typeId?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string
  ): Promise<TrainingRestrictionEventsResult> {
    return this.service.listEvents({
      typeId: typeId === undefined || typeId === '' ? undefined : Number(typeId),
      before,
      limit: limit === undefined || limit === '' ? undefined : Number(limit)
    });
  }

  @Post('catalog/refresh')
  @HttpCode(HttpStatus.OK)
  @Permissions('training-restrictions:write')
  refreshCatalog(): Promise<TrainingRestrictionsOverview> {
    return this.service.refreshCatalog();
  }

  @Put(':typeId')
  @Permissions('training-restrictions:write')
  set(
    @Param('typeId') typeId: string,
    @Body() dto: SetTrainingRestrictionDto,
    @CurrentUser() user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    return this.service.setRange(Number(typeId), dto, user);
  }

  @Delete(':typeId')
  @Permissions('training-restrictions:write')
  reset(
    @Param('typeId') typeId: string,
    @Body() dto: ResetTrainingRestrictionDto,
    @CurrentUser() user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    return this.service.resetRange(Number(typeId), dto, user);
  }
}
