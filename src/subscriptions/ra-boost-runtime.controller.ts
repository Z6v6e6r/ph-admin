import { Body, Controller, Header, Headers, HttpCode, HttpStatus, Post, UseFilters } from '@nestjs/common';
import { IsString, Matches } from 'class-validator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import { RaBoostRuntimeService } from './ra-boost-runtime.service';
import { SubscriptionsExceptionFilter } from './subscriptions-exception.filter';

export class RaBoostContextDto {
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/)
  purchaseKey!: string;
}

@Controller('internal/subscriptions/trusted-shadows')
@Roles()
@UseFilters(SubscriptionsExceptionFilter)
export class RaBoostRuntimeController {
  constructor(private readonly service: RaBoostRuntimeService) {}

  @Post('ra-boost-addon-context')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  read(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integrationToken: string | undefined,
    @Body() dto: RaBoostContextDto
  ) {
    return this.service.read(authorization, integrationToken, dto.purchaseKey);
  }
}
