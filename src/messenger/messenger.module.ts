import { AuthModule } from '../auth/auth.module';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CustomerDialogInterceptor } from '../customers/customer-dialog.interceptor';
import { Module } from '@nestjs/common';
import { VivaAdminModule } from '../integrations/viva/viva-admin.module';
import { QuickRepliesModule } from '../quick-replies/quick-replies.module';
import { SupportModule } from '../support/support.module';
import { AiConnectorService } from './ai/ai-connector.service';
import { MessengerController } from './messenger.controller';
import { MessengerPersistenceService } from './messenger-persistence.service';
import { MessengerService } from './messenger.service';
import { PiterBroadcastSettingsController } from './piter-broadcast-settings.controller';

@Module({
  imports: [AuthModule, QuickRepliesModule, SupportModule, VivaAdminModule],
  controllers: [MessengerController, PiterBroadcastSettingsController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: CustomerDialogInterceptor },
    MessengerService,
    AiConnectorService,
    MessengerPersistenceService
  ],
  exports: [MessengerService]
})
export class MessengerModule {}
