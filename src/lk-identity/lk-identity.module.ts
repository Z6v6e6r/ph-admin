import { Module } from '@nestjs/common';
import { VivaAdminModule } from '../integrations/viva/viva-admin.module';
import { Lk2PlayerCardController } from './lk2-player-card.controller';
import { LkIdentityController } from './lk-identity.controller';
import { LkIdentityService } from './lk-identity.service';

@Module({
  imports: [VivaAdminModule],
  controllers: [LkIdentityController, Lk2PlayerCardController],
  providers: [LkIdentityService],
  exports: [LkIdentityService]
})
export class LkIdentityModule {}
