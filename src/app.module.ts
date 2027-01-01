import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AdvertisingModule } from './advertising/advertising.module';
import { AuthModule } from './auth/auth.module';
import { BotAuthModule } from './bot-auth/bot-auth.module';
import { ClientScriptModule } from './client-script/client-script.module';
import { CommunitiesModule } from './communities/communities.module';
import { RequestMetricsInterceptor } from './common/observability/request-metrics.interceptor';
import { RequestMetricsService } from './common/observability/request-metrics.service';
import { AdminAuditInterceptor } from './common/observability/admin-audit.interceptor';
import { GameRestrictionsModule } from './game-restrictions/game-restrictions.module';
import { GamesModule } from './games/games.module';
import { LkIdentityModule } from './lk-identity/lk-identity.module';
import { TelegramConnectorModule } from './integrations/telegram/telegram-connector.module';
import { MessengerModule } from './messenger/messenger.module';
import { PlayerRatingsModule } from './player-ratings/player-ratings.module';
import { QrLinksModule } from './qr-links/qr-links.module';
import { ReferralLinksModule } from './referral-links/referral-links.module';
import { ResidencyCheckModule } from './residency-check/residency-check.module';
import { ResidentServicesModule } from './resident-services/resident-services.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { SupportModule } from './support/support.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { RolesGuard } from './common/rbac/roles.guard';
import { PadlhubAdminProxyModule } from './padlhub-admin-proxy/padlhub-admin-proxy.module';
import { SystemController } from './system/system.controller';
import { TournamentsModule } from './tournaments/tournaments.module';
import { TrainingRestrictionsModule } from './training-restrictions/training-restrictions.module';
import { CustomersController } from './customers/customers.controller';
import { UiController } from './ui/ui.controller';
import { PilotAdminController } from './pilot-admin/pilot-admin.controller';
import { PilotAdminService } from './pilot-admin/pilot-admin.service';
import { WebPushModule } from './web-push/web-push.module';
import { TrafficModule } from './traffic/traffic.module';

@Module({
  imports: [
    AdvertisingModule,
    AuthModule,
    BotAuthModule,
    ClientScriptModule,
    CommunitiesModule,
    GamesModule,
    GameRestrictionsModule,
    LkIdentityModule,
    TournamentsModule,
    TrainingRestrictionsModule,
    MessengerModule,
    PlayerRatingsModule,
    PadlhubAdminProxyModule,
    QrLinksModule,
    ReferralLinksModule,
    ResidencyCheckModule,
    ResidentServicesModule,
    SchedulingModule,
    SubscriptionsModule,
    SupportModule,
    TelegramConnectorModule,
    WebPushModule,
    TrafficModule
  ],
  controllers: [SystemController, UiController, CustomersController, PilotAdminController],
  providers: [
    PilotAdminService,
    RequestMetricsService,
    {
      provide: APP_GUARD,
      useClass: RolesGuard
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestMetricsInterceptor
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AdminAuditInterceptor
    }
  ]
})
export class AppModule {}
