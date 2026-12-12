import { Module } from '@nestjs/common';
import { LegalEntitiesController } from './legal-entities.controller';
import { LegalEntitiesRepository } from './legal-entities.repository';
import { LegalEntitiesService } from './legal-entities.service';

@Module({
  controllers: [LegalEntitiesController],
  providers: [LegalEntitiesRepository, LegalEntitiesService]
})
export class LegalEntitiesModule {}
