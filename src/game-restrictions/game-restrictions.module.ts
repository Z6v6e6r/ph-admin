import { Module } from '@nestjs/common';
import { GameRestrictionsController } from './game-restrictions.controller';
import { GameRestrictionsInternalController } from './game-restrictions-internal.controller';
import { GameRestrictionsRepository } from './game-restrictions.repository';
import { GameRestrictionsService } from './game-restrictions.service';

@Module({
  controllers: [GameRestrictionsController, GameRestrictionsInternalController],
  providers: [GameRestrictionsRepository, GameRestrictionsService],
  exports: [GameRestrictionsService]
})
export class GameRestrictionsModule {}
