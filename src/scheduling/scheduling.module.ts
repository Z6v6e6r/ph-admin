import { Module } from '@nestjs/common';
import { SchedulingController } from './scheduling.controller';
import { SchedulingService } from './scheduling.service';
import { SCHEDULING_STORE, createSchedulingStore } from './scheduling.store';

@Module({
  controllers: [SchedulingController],
  providers: [
    {
      provide: SCHEDULING_STORE,
      useFactory: createSchedulingStore
    },
    SchedulingService
  ],
  exports: [SchedulingService]
})
export class SchedulingModule {}

