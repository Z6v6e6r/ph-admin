import {
  Body,
  ConflictException,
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
    @Query('directionId') directionId?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string
  ): Promise<TrainingRestrictionEventsResult> {
    return this.service.listEvents({
      typeId: typeId === undefined || typeId === '' ? undefined : Number(typeId),
      directionId: directionId === undefined || directionId === '' ? undefined : Number(directionId),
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

  @Put(':typeId/directions/:directionId')
  @Permissions('training-restrictions:write')
  setDirection(
    @Param('typeId') typeId: string,
    @Param('directionId') directionId: string,
    @Body() dto: SetTrainingRestrictionDto,
    @CurrentUser() user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    return this.service.setDirectionRange(Number(typeId), Number(directionId), dto, user);
  }

  @Delete(':typeId/directions/:directionId')
  @Permissions('training-restrictions:write')
  resetDirection(
    @Param('typeId') typeId: string,
    @Param('directionId') directionId: string,
    @Body() dto: ResetTrainingRestrictionDto,
    @CurrentUser() user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    return this.service.resetDirectionRange(Number(typeId), Number(directionId), dto, user);
  }

  /**
   * Compatibility tombstone for the pre-direction API. It must never create or
   * change a category-wide rule; a bare 404 would be ambiguous for an old admin tab,
   * so the server says explicitly that a direction is required.
   */
  @Put(':typeId')
  @Permissions('training-restrictions:write')
  legacySet(): never {
    throw new ConflictException({
      code: 'DIRECTION_SCOPE_REQUIRED',
      message: 'Training restrictions are direction-scoped; use /:typeId/directions/:directionId'
    });
  }

  @Delete(':typeId')
  @Permissions('training-restrictions:write')
  legacyReset(): never {
    throw new ConflictException({
      code: 'DIRECTION_SCOPE_REQUIRED',
      message: 'Training restrictions are direction-scoped; use /:typeId/directions/:directionId'
    });
  }
}
