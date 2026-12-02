import { BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Header, Headers, HttpCode, HttpStatus, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import { GameRestrictionsService } from '../game-restrictions/game-restrictions.service';
import { PlayerRatingsService } from '../player-ratings/player-ratings.service';
import { normalizeRatingNumeric, ratingNumericToGrade } from '../player-ratings/player-ratings.types';
import { EvaluateGameEligibilityDto } from './dto/evaluate-game-eligibility.dto';
import { trainingRestrictionsTenantId, TrainingEligibilityResult } from './training-restrictions.types';

@Controller('internal/game-eligibility')
@Roles()
export class GameEligibilityController {
  constructor(
    private readonly ratings: PlayerRatingsService,
    private readonly gameRestrictions: GameRestrictionsService
  ) {}

  @Post('evaluate')
  @SkipAdminMutationAudit()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async evaluate(
    @Headers('x-cup-game-eligibility-token') token: string | undefined,
    @Body() input: EvaluateGameEligibilityDto
  ) {
    const expected = process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN?.trim() ?? '';
    if (expected.length < 24) throw new ServiceUnavailableException({ code: 'GAME_ELIGIBILITY_NOT_CONFIGURED' });
    const digest = (value: string) => createHash('sha256').update(value).digest();
    if (!token || !timingSafeEqual(digest(expected), digest(token))) {
      throw new UnauthorizedException({ code: 'GAME_ELIGIBILITY_UNAUTHORIZED' });
    }
    const tenantId = trainingRestrictionsTenantId();
    if (input.tenantId !== tenantId) throw new ForbiddenException({ code: 'GAME_ELIGIBILITY_TENANT_MISMATCH' });
    if (!input.clientId.trim()) throw new BadRequestException({ code: 'PLAYER_IDENTITY_REQUIRED' });
    // The CUP setting is authoritative once it exists; the environment value is the
    // bootstrap/default for installations that never opened «Уровень → Ограничения игр».
    const resolved = await this.gameRestrictions.resolveGuardMode();
    const mode = resolved.mode.toLowerCase();
    if (!['off', 'shadow', 'enforce'].includes(mode)) throw new ServiceUnavailableException({ code: 'GAME_LEVEL_MODE_INVALID' });
    if ((input.minLevel === null) !== (input.maxLevel === null)
      || (input.minLevel !== null && input.maxLevel !== null && input.minLevel > input.maxLevel)) {
      throw new BadRequestException({ code: 'LEVEL_RULE_INVALID' });
    }
    const rule = input.minLevel !== null && input.maxLevel !== null
      ? { minLevel: input.minLevel, maxLevel: input.maxLevel } : null;
    const result = (code: TrainingEligibilityResult['code'], level: number | null = null) => ({
      schemaVersion: 1 as const, requestId: input.requestId, activityId: input.activityId, action: input.action, tenantId,
      decision: ['GUARD_DISABLED', 'UNRESTRICTED', 'ELIGIBLE'].includes(code) ? 'ALLOW' as const : 'DENY' as const,
      code, retryable: code === 'SOURCE_UNAVAILABLE', enforced: mode === 'enforce', shadow: mode === 'shadow',
      rule, player: level === null ? null : { level, grade: ratingNumericToGrade(level) }, evaluatedAt: new Date().toISOString()
    });
    if (mode === 'off') return result('GUARD_DISABLED');
    if (!rule) return result('UNRESTRICTED');

    try {
      const current = await this.ratings.resolveCanonicalLevelByIdentity({ clientId: input.clientId, phone: input.phone ?? '' });
      if (current === null) return result('LEVEL_UNKNOWN');
      const rating = normalizeRatingNumeric(current.ratingNumeric);
      if (rating === null) return result('SOURCE_UNAVAILABLE');
      return result(rating >= rule.minLevel && rating <= rule.maxLevel ? 'ELIGIBLE' : 'OUT_OF_RANGE', rating);
    } catch (error) {
      return result(error instanceof ConflictException ? 'LEVEL_IDENTITY_CONFLICT' : 'SOURCE_UNAVAILABLE');
    }
  }
}
