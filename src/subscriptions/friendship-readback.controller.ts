import { Body, Controller, Header, Headers, HttpCode, HttpStatus, Post, UseFilters } from '@nestjs/common';
import { IsIn, IsString, Matches } from 'class-validator';
import { Roles } from '../common/rbac/roles.decorator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { SubscriptionRuntimeContextService } from './subscription-runtime-context.service';
import { SubscriptionsExceptionFilter } from './subscriptions-exception.filter';
import { FRIENDSHIP_PRODUCTS, readFriendshipAnchors } from './friendship-readback';

class FriendshipPurchaseDto {
  @IsString() @Matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/)
  transactionId!: string;

  @IsIn(FRIENDSHIP_PRODUCTS)
  productId!: typeof FRIENDSHIP_PRODUCTS[number];
}

@Controller('internal/subscriptions/trusted-shadows')
@Roles()
@UseFilters(SubscriptionsExceptionFilter)
export class FriendshipReadbackController {
  constructor(private readonly runtime: SubscriptionRuntimeContextService, private readonly viva: VivaAdminService) {}

  @Post('friendship-purchase-readback')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Headers('authorization') authorization: string | undefined,
    @Headers('x-subscriptions-integration-token') integration: string | undefined,
    @Body() dto: FriendshipPurchaseDto) {
    const actor = await this.runtime.authorizeFriendshipReadback(authorization, integration);
    try {
      const evidence = await this.viva.readFriendshipPurchase(actor.providerClientId, dto.transactionId);
      return readFriendshipAnchors(evidence, { ...dto, providerClientId: actor.providerClientId });
    } catch {
      return { state: 'UNVERIFIED' } as const;
    }
  }
}
