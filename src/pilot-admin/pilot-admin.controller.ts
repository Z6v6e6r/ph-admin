import { Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { RequestWithUser } from '../common/rbac/request-user.interface';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { PilotAdminService } from './pilot-admin.service';

@Controller('pilot/game-sales')
export class PilotAdminController {
  constructor(private readonly service: PilotAdminService) {}

  @Get(':feature')
  @CurrentAdminSession()
  read(@Req() request: RequestWithUser, @Param('feature') feature: string,
    @Res({ passthrough: true }) response: Response): Promise<unknown> {
    return this.service.handle(request, feature, this.headers(response));
  }

  @Post(':feature')
  @HttpCode(200)
  @CurrentAdminSession()
  command(@Req() request: RequestWithUser, @Param('feature') feature: string,
    @Res({ passthrough: true }) response: Response, @Body() body: unknown): Promise<unknown> {
    return this.service.handle(request, feature, this.headers(response), { body });
  }

  private headers(response: Response) {
    const correlationId = randomUUID();
    response.setHeader('X-Correlation-ID', correlationId);
    response.setHeader('X-Game-Sales-Version', '1');
    response.setHeader('Cache-Control', 'private, no-store');
    return correlationId;
  }
}
