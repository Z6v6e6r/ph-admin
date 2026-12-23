import { Module } from '@nestjs/common';
import { BotAuthController } from './bot-auth.controller';
import { BotAuthService } from './bot-auth.service';

@Module({
  controllers: [BotAuthController],
  providers: [BotAuthService],
  exports: [BotAuthService]
})
export class BotAuthModule {}
