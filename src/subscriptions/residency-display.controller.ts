import { CheckoutRecovery } from './checkout-recovery';
import {
  Body, Controller, Header, Headers, HttpCode, Post, UseFilters
} from '@nestjs/common';
import { IsUUID } from 'class-validator';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { ResidencyProviderSyncService } from './residency-provider-sync.service';
import { SubscriptionsExceptionFilter } from './subscriptions-exception.filter';

export class ResidencyDisplayDto {
  @IsUUID()
  clientSubscriptionId!: string;
}

@Controller('subscriptions')
@UseFilters(SubscriptionsExceptionFilter)
export class ResidencyDisplayController {
  constructor(private readonly residency: ResidencyProviderSyncService, private readonly recovery: CheckoutRecovery) {}

  // Explicit recovery command. The bearer and owned provider evidence determine the purchase.
  @Post('residency-recheck')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @SkipAdminMutationAudit()
  async recheck(@Headers('authorization') authorization: string | undefined, @Body() dto: ResidencyDisplayDto) {
    return this.residency.recheckPaidDisplay(authorization, dto.clientSubscriptionId,
      (client, tx) => this.recovery.recheckOwnedPayment(client, tx));
  }

  // Keep the instance ID out of access logs. No invoice recovery, activation or booking.
  @Post('residency-display')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @SkipAdminMutationAudit()
  async display(@Headers('authorization') authorization: string | undefined, @Body() dto: ResidencyDisplayDto) {
    return this.residency.readPaidDisplay(authorization, dto.clientSubscriptionId);
  }
}
