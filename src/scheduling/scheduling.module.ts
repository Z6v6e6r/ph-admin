import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { VivaAdminModule } from '../integrations/viva/viva-admin.module';
import { VivaRequestGovernorService } from '../integrations/viva/viva-request-governor.service';
import { ZavidovoSchedule } from '../integrations/viva/zavidovo-schedule';
import { SchedulingController } from './scheduling.controller';
import { SchedulingService } from './scheduling.service';
import { SCHEDULING_STORE, createSchedulingStore } from './scheduling.store';

@Module({
  imports: [AuthModule, VivaAdminModule],
  controllers: [SchedulingController],
  providers: [
    {
      provide: SCHEDULING_STORE,
      useFactory: createSchedulingStore
    },
    VivaRequestGovernorService,
    ZavidovoSchedule,
    SchedulingService
  ],
  exports: [SchedulingService]
})
export class SchedulingModule {}
