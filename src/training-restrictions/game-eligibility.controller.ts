import { BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Header, Headers, HttpCode, HttpStatus, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import {
  GameEligibilityCode,
  GameEligibilityNetworkRange,
  GameEligibilityResult,
  gameCorridorRange,
  intersectCorridorWithRule
} from '../game-restrictions/game-restrictions.types';
import { GameRestrictionsService } from '../game-restrictions/game-restrictions.service';
import { PlayerRatingsService } from '../player-ratings/player-ratings.service';
import {
  PlayerRatingGrade,
  normalizeRatingNumeric,
  ratingNumericToGrade
} from '../player-ratings/player-ratings.types';
import { EvaluateGameEligibilityDto } from './dto/evaluate-game-eligibility.dto';
import { trainingRestrictionsTenantId } from './training-restrictions.types';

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
    // LEVEL-D04: the mode and the network corridor are read from one authoritative CUP
    // document, so a decision can never mix a mode from one revision with a corridor from
    // another.
    const resolved = await this.gameRestrictions.resolveGuardSettings();
    const mode = resolved.mode.toLowerCase();
    if (!['off', 'shadow', 'enforce'].includes(mode)) throw new ServiceUnavailableException({ code: 'GAME_LEVEL_MODE_INVALID' });
    if ((input.minLevel === null) !== (input.maxLevel === null)
      || (input.minLevel !== null && input.maxLevel !== null && input.minLevel > input.maxLevel)) {
      throw new BadRequestException({ code: 'LEVEL_RULE_INVALID' });
    }
    const rule = input.minLevel !== null && input.maxLevel !== null
      ? { minLevel: input.minLevel, maxLevel: input.maxLevel } : null;
    const result = (
      code: GameEligibilityCode,
      level: number | null = null,
      networkRange: GameEligibilityNetworkRange | null = null,
      effectiveRange: { minLevel: number; maxLevel: number } | null = null
    ): GameEligibilityResult => ({
      schemaVersion: 1 as const, requestId: input.requestId, activityId: input.activityId, action: input.action, tenantId,
      decision: ['GUARD_DISABLED', 'UNRESTRICTED', 'ELIGIBLE'].includes(code) ? 'ALLOW' as const : 'DENY' as const,
      code,
      retryable: code === 'SOURCE_UNAVAILABLE',
      enforced: mode === 'enforce', shadow: mode === 'shadow',
      rule,
      networkRange,
      effectiveRange,
      networkScope: 'ALL_STATIONS' as const,
      revision: resolved.revision,
      player: level === null ? null : { level, grade: ratingNumericToGrade(level) as PlayerRatingGrade },
      evaluatedAt: new Date().toISOString()
    });

    // OFF removes the new LEVEL veto entirely. It never deletes the stored settings and
    // never touches confirmed participations.
    if (mode === 'off') return result('GUARD_DISABLED');

    // LEVEL-D04: the network corridor is mandatory for every station and every managed
    // channel. An individual rule may only narrow it; the absence of an individual rule
    // does not cancel it.
    const corridor = resolved.corridor;
    let networkRange: GameEligibilityNetworkRange | null = null;
    if (corridor !== null) {
      // The anchor is the canonical organizer level resolved by CUP, never a number the
      // caller supplies: a caller-chosen anchor would let a client move its own corridor.
      const organizerLevel = await this.resolveOrganizerLevel(input);
      if (organizerLevel.state !== 'ok') {
        // Fail closed and say why. Silent admission here would be exactly the bypass the
        // network corridor exists to prevent.
        const code: GameEligibilityCode = organizerLevel.state === 'conflict'
          ? 'LEVEL_IDENTITY_CONFLICT'
          : organizerLevel.state === 'unavailable'
            ? 'SOURCE_UNAVAILABLE'
            : 'LEVEL_ANCHOR_UNAVAILABLE';
        return result(code);
      }
      const range = gameCorridorRange(organizerLevel.level, corridor);
      if (range === null) return result('SOURCE_UNAVAILABLE');
      networkRange = {
        organizerLevel: range.organizerLevel,
        minLevel: range.minLevel,
        maxLevel: range.maxLevel,
        clampedLower: range.clampedLower,
        clampedUpper: range.clampedUpper
      };
    }

    const effective = intersectCorridorWithRule(networkRange, rule);
    if (effective === null) return result('UNRESTRICTED');
    const effectiveRange = { minLevel: effective.minLevel, maxLevel: effective.maxLevel };
    if (effective.disjoint) return result('RULE_OUTSIDE_CORRIDOR', null, networkRange, effectiveRange);

    try {
      const current = await this.ratings.resolveCanonicalLevelByIdentity({ clientId: input.clientId, phone: input.phone ?? '' });
      if (current === null) return result('LEVEL_UNKNOWN', null, networkRange, effectiveRange);
      const rating = normalizeRatingNumeric(current.ratingNumeric);
      if (rating === null) return result('SOURCE_UNAVAILABLE', null, networkRange, effectiveRange);
      const eligible = rating >= effectiveRange.minLevel && rating <= effectiveRange.maxLevel;
      return result(eligible ? 'ELIGIBLE' : 'OUT_OF_RANGE', rating, networkRange, effectiveRange);
    } catch (error) {
      return result(
        error instanceof ConflictException ? 'LEVEL_IDENTITY_CONFLICT' : 'SOURCE_UNAVAILABLE',
        null,
        networkRange,
        effectiveRange
      );
    }
  }

  /**
   * LEVEL-D04: the corridor is measured from the canonical level of the game organizer.
   * CUP resolves it from its own rating store; a historical game without a resolvable
   * organizer has no anchor and therefore no admissible ENFORCE decision.
   */
  private async resolveOrganizerLevel(
    input: EvaluateGameEligibilityDto
  ): Promise<{ state: 'ok'; level: number } | { state: 'missing' } | { state: 'conflict' } | { state: 'unavailable' }> {
    const organizerClientId = String(input.organizerClientId ?? '').trim();
    const organizerPhone = String(input.organizerPhone ?? '').trim();
    if (!organizerClientId && !organizerPhone) return { state: 'missing' };
    try {
      const current = await this.ratings.resolveCanonicalLevelByIdentity({
        clientId: organizerClientId,
        phone: organizerPhone
      });
      if (current === null) return { state: 'missing' };
      const level = normalizeRatingNumeric(current.ratingNumeric);
      if (level === null) return { state: 'unavailable' };
      return { state: 'ok', level };
    } catch (error) {
      return error instanceof ConflictException ? { state: 'conflict' } : { state: 'unavailable' };
    }
  }
}
