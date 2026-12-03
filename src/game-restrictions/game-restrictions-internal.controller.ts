import {
  Controller,
  Get,
  Header,
  Headers,
  Query
} from '@nestjs/common';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import { GameRestrictionsService } from './game-restrictions.service';
import { GameRestrictionsRulesResult } from './game-restrictions.types';

@Controller('internal/game-restrictions')
@Roles()
export class GameRestrictionsInternalController {
  constructor(private readonly service: GameRestrictionsService) {}

  @Get('rules')
  @SkipAdminMutationAudit()
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async rules(
    @Headers('x-cup-game-restrictions-token') integrationToken: string | undefined,
    @Query('organizerLevel') organizerLevel?: string
  ): Promise<GameRestrictionsRulesResult> {
    await this.service.assertIntegrationToken(integrationToken);
    return this.service.rules(organizerLevel);
  }
}
