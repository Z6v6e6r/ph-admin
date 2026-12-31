import {
  BadRequestException, Controller, Get, Header, Headers, Query, ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Roles } from '../common/rbac/roles.decorator';
import { HOME_TENANT, homeDates } from './home-events';
import { HomeEventsService } from './home-events.service';

@Controller('internal/home-events')
@Roles()
export class HomeEventsController {
  constructor(private readonly schedules: HomeEventsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Headers('x-cup-home-events-token') token: string | undefined,
    @Query() query: Record<string, unknown>) {
    const expected = process.env.CUP_HOME_EVENTS_TOKEN?.trim();
    if (!expected || expected.length < 32) throw new ServiceUnavailableException('HOME_EVENTS_DISABLED');
    const digest = (s: string) => createHash('sha256').update(s).digest();
    if (typeof token !== 'string' || !timingSafeEqual(digest(token), digest(expected)))
      throw new UnauthorizedException('HOME_EVENTS_UNAUTHORIZED');
    const now = Date.now();
    const window = homeDates(now);
    const { from, to, tenant } = query;
    const start = typeof from === 'string' ? window.indexOf(from) : -1;
    const end = typeof to === 'string' ? window.indexOf(to) : -1;
    if (tenant !== HOME_TENANT || start < 0 || end < start || end - start >= 7 ||
        Object.keys(query).some(k => !['from','to','tenant'].includes(k)))
      throw new BadRequestException('HOME_EVENTS_RANGE');
    const dates = window.slice(start, end + 1);
    try {
      const result = await this.schedules.read(dates, now);
      return { version: 1, tenant, from, to, generatedAt: now, ...result };
    } catch {
      throw new ServiceUnavailableException('HOME_EVENTS_UNAVAILABLE');
    }
  }
}
