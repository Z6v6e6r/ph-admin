import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { BotAuthService } from './bot-auth.service';

@Controller('integrations/bot-auth')
export class BotAuthController {
  constructor(private readonly botAuthService: BotAuthService) {}

  @Post('max/update')
  @HttpCode(200)
  async handleMaxUpdate(
    @Headers('x-bot-auth-token') token: string | undefined,
    @Body() body: unknown
  ): Promise<{ handled: boolean }> {
    if (!this.botAuthService.isEnabled()) return { handled: false };
    this.botAuthService.assertIngressToken(token);
    return this.botAuthService.handleMaxUpdate(body);
  }
}
