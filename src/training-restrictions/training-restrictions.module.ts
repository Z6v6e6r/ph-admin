import { Module } from '@nestjs/common';
import { GameRestrictionsModule } from '../game-restrictions/game-restrictions.module';
import { VivaAdminModule } from '../integrations/viva/viva-admin.module';
import { PlayerRatingsModule } from '../player-ratings/player-ratings.module';
import { GameEligibilityController } from './game-eligibility.controller';
import { TrainingEligibilityController } from './training-eligibility.controller';
import { TrainingRestrictionsRepository } from './training-restrictions.repository';
import { TrainingRestrictionsController } from './training-restrictions.controller';
import { TrainingRestrictionsService } from './training-restrictions.service';
import { TrainingTypeCatalogService } from './training-type-catalog.service';

@Module({
  imports: [PlayerRatingsModule, VivaAdminModule, GameRestrictionsModule],
  controllers: [TrainingRestrictionsController, TrainingEligibilityController, GameEligibilityController],
  providers: [
    TrainingRestrictionsRepository,
    TrainingTypeCatalogService,
    TrainingRestrictionsService
  ],
  exports: [TrainingRestrictionsService]
})
export class TrainingRestrictionsModule {}
