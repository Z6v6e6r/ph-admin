import { BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Header, Headers, HttpCode, HttpStatus, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import {
  GameEligibilityAnchor,
  GameEligibilityCode,
  GameEligibilityNetworkRange,
  GameEligibilityResult,
  GameRestrictionMode,
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_SAVED_RANGE_CONTRACT,
  expandSavedGameRange,
  LEVEL_GAME_SCALE,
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
import { EvaluateGameEligibilityDto, GameContextDto } from './dto/evaluate-game-eligibility.dto';
import { trainingRestrictionsTenantId } from './training-restrictions.types';

type LevelRange = { minLevel: number; maxLevel: number };
type ParticipantLevel =
  | { state: 'ok'; level: number }
  | { state: 'missing' }
  | { state: 'conflict' }
  | { state: 'unavailable' };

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
  ): Promise<GameEligibilityResult> {
    const expected = process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN?.trim() ?? '';
    if (expected.length < 24) throw new ServiceUnavailableException({ code: 'GAME_ELIGIBILITY_NOT_CONFIGURED' });
    const digest = (value: string) => createHash('sha256').update(value).digest();
    if (!token || !timingSafeEqual(digest(expected), digest(token))) {
      throw new UnauthorizedException({ code: 'GAME_ELIGIBILITY_UNAUTHORIZED' });
    }
    const tenantId = trainingRestrictionsTenantId();
    if (input.tenantId !== tenantId) throw new ForbiddenException({ code: 'GAME_ELIGIBILITY_TENANT_MISMATCH' });
    if (!input.clientId.trim()) throw new BadRequestException({ code: 'PLAYER_IDENTITY_REQUIRED' });
    if (
      (input.minLevel === null) !== (input.maxLevel === null) ||
      (input.minLevel !== null && input.maxLevel !== null && input.minLevel > input.maxLevel)
    ) {
      throw new BadRequestException({ code: 'LEVEL_RULE_INVALID' });
    }
    const savedRangePolicy = input.policyContract === LEVEL_GAME_SAVED_RANGE_CONTRACT;
    const usesD04 = savedRangePolicy || input.policyContract === LEVEL_GAME_POLICY_CONTRACT;
    const d04Context = usesD04 ? input.gameContext : undefined;
    if (usesD04) {
      if (!d04Context) throw new BadRequestException({ code: 'GAME_CONTEXT_REQUIRED' });
      this.assertD04Context(input, d04Context, savedRangePolicy);
    } else if (input.gameContext !== undefined) {
      // A D04 context without the explicit contract marker must not be answered by the
      // legacy branch: that would silently ignore the anchor and the rule state.
      throw new BadRequestException({ code: 'POLICY_CONTRACT_REQUIRED' });
    }

    // LEVEL-D04: the mode and the network corridor are read from one fresh authoritative
    // CUP document. A previously cached OFF must never authorize a later admission.
    const resolved = await this.gameRestrictions.resolveGuardSettings();
    const mode = resolved.mode.toLowerCase();
    if (!['off', 'shadow', 'enforce'].includes(mode)) {
      throw new ServiceUnavailableException({ code: 'GAME_LEVEL_MODE_INVALID' });
    }

    if (d04Context) {
      if (resolved.source !== 'SETTINGS') {
        // No persisted CUP setting means there is no authoritative GAME mode/corridor in
        // the D04-managed contour. Falling back to the environment would be a second,
        // local switch; fail closed instead.
        throw new ServiceUnavailableException({
          code: 'GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE',
          message: 'LEVEL-D04 requires persisted CUP game restrictions settings'
        });
      }
      return this.evaluateD04(input, d04Context, resolved.mode, resolved.corridor, resolved.revision);
    }

    return this.evaluateLegacy(input, resolved.mode, resolved.corridor, resolved.revision);
  }

  /**
   * LEVEL-D04: the immutable organizer snapshot supplied by the trusted writer is the
   * only anchor for a historical game. CUP never recomputes it from the current organizer
   * level on JOIN. CREATE may produce the first snapshot from a fresh canonical read.
   */
  private async evaluateD04(
    input: EvaluateGameEligibilityDto,
    context: GameContextDto,
    mode: GameRestrictionMode,
    corridor: { lowerOffset: number; upperOffset: number } | null,
    policyRevision: number
  ): Promise<GameEligibilityResult> {
    const savedRangePolicy = input.policyContract === LEVEL_GAME_SAVED_RANGE_CONTRACT;
    const organizerClientId = this.organizerOf(context);
    const individualRange: LevelRange | null =
      input.minLevel !== null && input.maxLevel !== null
        ? { minLevel: input.minLevel, maxLevel: input.maxLevel }
        : null;
    const savedAnchor = this.echoAnchor(context, organizerClientId);
    const result = (
      code: GameEligibilityCode,
      params: {
        level?: number | null;
        networkRange?: GameEligibilityNetworkRange | null;
        rule?: LevelRange | null;
        anchor?: GameEligibilityAnchor | null;
        corridorApplied?: boolean;
        reason?: string;
      } = {}
    ): GameEligibilityResult => {
      const allow = code === 'GUARD_DISABLED' || code === 'UNRESTRICTED' || code === 'ELIGIBLE';
      return {
        schemaVersion: 1 as const,
        requestId: input.requestId,
        activityId: input.activityId,
        action: input.action,
        tenantId: input.tenantId,
        clientId: input.clientId,
        decision: allow ? 'ALLOW' as const : 'DENY' as const,
        code,
        retryable: code === 'SOURCE_UNAVAILABLE',
        enforced: mode === 'ENFORCE',
        shadow: mode === 'SHADOW',
        rule: params.rule ?? null,
        networkRange: params.networkRange ?? null,
        effectiveRange: params.rule ?? null,
        networkScope: 'ALL_STATIONS' as const,
        revision: policyRevision,
        policyRevision,
        player: params.level === null || params.level === undefined
          ? null
          : { level: params.level, grade: ratingNumericToGrade(params.level) as PlayerRatingGrade },
        evaluatedAt: new Date().toISOString(),
        policyContract: input.policyContract,
        gameContextRevision: context.revision,
        mode,
        policySource: 'SETTINGS',
        corridorApplied: params.corridorApplied === true,
        anchor: params.anchor ?? null,
        individualRange,
        individualRuleState: context.individualRuleState,
        ...(params.reason ? { reason: params.reason } : {})
      };
    };

    // Fresh trusted OFF removes the LEVEL veto entirely and must not read participant or
    // anchor data for LEVEL. The binding echoes are still returned so the writer can
    // compare them with its own actor/context.
    if (mode === 'OFF') {
      return result('GUARD_DISABLED', { anchor: savedAnchor, corridorApplied: false });
    }

    // An unreadable persisted individual rule is explicitly unresolved; it is not the
    // same as "no rule" and must never be interpreted as an unrestricted range.
    if (context.individualRuleState === 'UNRESOLVED') {
      return result('SOURCE_UNAVAILABLE', {
        anchor: savedAnchor,
        reason: 'GAME_CONTEXT_UNRESOLVED'
      });
    }

    if (savedRangePolicy) {
      if (input.action === 'CREATE_GAME' || individualRange === null) return result('UNRESTRICTED');
      const rule = corridor && expandSavedGameRange(individualRange, corridor);
      if (rule === null) return result('SOURCE_UNAVAILABLE', { reason: 'GAME_CONTEXT_UNRESOLVED' });
      const participant = await this.resolveParticipantLevel(input);
      const range = { rule, corridorApplied: true };
      switch (participant.state) {
        case 'missing': return result('LEVEL_UNKNOWN', range);
        case 'conflict': return result('LEVEL_IDENTITY_CONFLICT', range);
        case 'unavailable': return result('SOURCE_UNAVAILABLE', range);
        case 'ok': {
          const eligible = participant.level >= rule.minLevel && participant.level <= rule.maxLevel;
          return result(eligible ? 'ELIGIBLE' : 'OUT_OF_RANGE', { ...range, level: participant.level });
        }
      }
    }

    if (corridor === null) {
      // ENFORCE without a corridor cannot be a documented admission. SHADOW observes the
      // same would-error without blocking the command.
      return result('SOURCE_UNAVAILABLE', {
        anchor: savedAnchor,
        reason: 'GAME_CONTEXT_UNRESOLVED'
      });
    }

    let anchor = savedAnchor;
    if (anchor === null) {
      // A snapshot exists only for a game created with a trusted anchor. Re-reading the
      // organizer now would silently re-anchor a historical JOIN, so only a new CREATE
      // under ENFORCE may capture the first snapshot.
      if (input.action !== 'CREATE_GAME' || mode !== 'ENFORCE') {
        return result('SOURCE_UNAVAILABLE', {
          reason: 'GAME_ANCHOR_UNRESOLVED'
        });
      }
      try {
        const current = await this.ratings.resolveCanonicalLevelByIdentity({
          clientId: organizerClientId,
          phone: ''
        });
        const rating = current === null ? null : normalizeRatingNumeric(current.ratingNumeric);
        if (rating === null) {
          return result('SOURCE_UNAVAILABLE', { reason: 'GAME_ANCHOR_UNRESOLVED' });
        }
        anchor = {
          organizerClientId,
          ratingNumeric: rating,
          scale: LEVEL_GAME_SCALE,
          capturedAt: new Date().toISOString(),
          source: 'CUP_CANONICAL'
        };
      } catch (error) {
        return error instanceof ConflictException
          ? result('LEVEL_IDENTITY_CONFLICT', { reason: 'GAME_ANCHOR_UNRESOLVED' })
          : result('SOURCE_UNAVAILABLE', { reason: 'GAME_ANCHOR_UNRESOLVED' });
      }
    }

    const range = gameCorridorRange(anchor.ratingNumeric, corridor);
    if (range === null) {
      return result('SOURCE_UNAVAILABLE', { anchor, reason: 'GAME_CONTEXT_UNRESOLVED' });
    }
    const networkRange: GameEligibilityNetworkRange = {
      organizerLevel: range.organizerLevel,
      minLevel: range.minLevel,
      maxLevel: range.maxLevel,
      clampedLower: range.clampedLower,
      clampedUpper: range.clampedUpper
    };
    const effective = intersectCorridorWithRule(networkRange, individualRange);
    if (effective === null) {
      return result('SOURCE_UNAVAILABLE', { anchor, networkRange, reason: 'GAME_CONTEXT_UNRESOLVED' });
    }
    const effectiveRange: LevelRange = { minLevel: effective.minLevel, maxLevel: effective.maxLevel };
    if (effective.disjoint) {
      // LEVEL-D04: an empty intersection admits nobody. It is a normal range denial, not
      // an unavailable source and not an unrestricted fallback.
      return result('OUT_OF_RANGE', {
        anchor,
        networkRange,
        rule: effectiveRange,
        corridorApplied: true,
        reason: 'EMPTY_INTERSECTION'
      });
    }

    const participant = await this.resolveParticipantLevel(input);
    if (participant.state === 'missing') {
      return result('LEVEL_UNKNOWN', { anchor, networkRange, rule: effectiveRange, corridorApplied: true });
    }
    if (participant.state === 'conflict') {
      return result('LEVEL_IDENTITY_CONFLICT', { anchor, networkRange, rule: effectiveRange, corridorApplied: true });
    }
    if (participant.state === 'unavailable') {
      return result('SOURCE_UNAVAILABLE', { anchor, networkRange, rule: effectiveRange, corridorApplied: true });
    }
    const eligible =
      participant.level >= effectiveRange.minLevel && participant.level <= effectiveRange.maxLevel;
    return result(eligible ? 'ELIGIBLE' : 'OUT_OF_RANGE', {
      level: participant.level,
      anchor,
      networkRange,
      rule: effectiveRange,
      corridorApplied: true
    });
  }

  /** LEVEL-D04 wire validation that cannot be expressed by the flat DTO validators. */
  private assertD04Context(input: EvaluateGameEligibilityDto, context: GameContextDto, savedRangePolicy: boolean): void {
    const organizerClientId = this.organizerOf(context);
    if (savedRangePolicy && (context.anchor != null || context.organizerClientId != null
      || input.organizerClientId != null || input.organizerPhone != null)) {
      throw new BadRequestException({ code: 'GAME_CONTEXT_INVALID' });
    }
    if (!savedRangePolicy && input.action === 'CREATE_GAME' && !organizerClientId) {
      throw new BadRequestException({ code: 'GAME_ORGANIZER_REQUIRED' });
    }
    if (context.anchor && !organizerClientId) {
      throw new BadRequestException({ code: 'GAME_CONTEXT_INVALID' });
    }
    if (context.anchor && !this.isCanonicalTimestamp(context.anchor.capturedAt)) {
      throw new BadRequestException({ code: 'GAME_CONTEXT_INVALID' });
    }
    if (
      context.individualRuleState === 'UNRESOLVED' &&
      (input.minLevel !== null || input.maxLevel !== null)
    ) {
      // UNRESOLVED uses null placeholders on the wire. A numeric pair would claim a
      // valid rule that the writer just declared unreadable.
      throw new BadRequestException({ code: 'GAME_CONTEXT_INVALID' });
    }
  }

  private organizerOf(context: GameContextDto): string {
    return String(context.organizerClientId ?? '').trim();
  }

  private echoAnchor(
    context: GameContextDto,
    organizerClientId: string
  ): GameEligibilityAnchor | null {
    if (!context.anchor) return null;
    return {
      organizerClientId,
      ratingNumeric: context.anchor.ratingNumeric,
      scale: LEVEL_GAME_SCALE,
      capturedAt: context.anchor.capturedAt,
      source: 'CUP_CANONICAL'
    };
  }

  private isCanonicalTimestamp(value: string): boolean {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    const iso = date.toISOString();
    return value === iso || value === iso.replace('.000Z', 'Z');
  }

  private async resolveParticipantLevel(input: EvaluateGameEligibilityDto): Promise<ParticipantLevel> {
    try {
      const current = await this.ratings.resolveCanonicalLevelByIdentity({
        clientId: input.clientId,
        phone: input.phone ?? ''
      });
      if (current === null) return { state: 'missing' };
      const level = normalizeRatingNumeric(current.ratingNumeric);
      if (level === null) return { state: 'unavailable' };
      return { state: 'ok', level };
    } catch (error) {
      return error instanceof ConflictException ? { state: 'conflict' } : { state: 'unavailable' };
    }
  }

  /**
   * Legacy branch kept wire-compatible for existing callers. It resolves the organizer
   * live, so its answer is explicitly not a D04 binding and carries no D04 marker.
   */
  private async evaluateLegacy(
    input: EvaluateGameEligibilityDto,
    mode: GameRestrictionMode,
    corridor: { lowerOffset: number; upperOffset: number } | null,
    revision: number
  ): Promise<GameEligibilityResult> {
    const rule = input.minLevel !== null && input.maxLevel !== null
      ? { minLevel: input.minLevel, maxLevel: input.maxLevel } : null;
    const result = (
      code: GameEligibilityCode,
      level: number | null = null,
      networkRange: GameEligibilityNetworkRange | null = null,
      effectiveRange: LevelRange | null = null
    ): GameEligibilityResult => ({
      schemaVersion: 1 as const,
      requestId: input.requestId,
      activityId: input.activityId,
      action: input.action,
      tenantId: input.tenantId,
      decision: ['GUARD_DISABLED', 'UNRESTRICTED', 'ELIGIBLE'].includes(code)
        ? 'ALLOW' as const
        : 'DENY' as const,
      code,
      retryable: code === 'SOURCE_UNAVAILABLE',
      enforced: mode === 'ENFORCE',
      shadow: mode === 'SHADOW',
      rule,
      networkRange,
      effectiveRange,
      networkScope: 'ALL_STATIONS' as const,
      revision,
      player: level === null ? null : { level, grade: ratingNumericToGrade(level) as PlayerRatingGrade },
      evaluatedAt: new Date().toISOString()
    });

    if (mode === 'OFF') return result('GUARD_DISABLED');

    let networkRange: GameEligibilityNetworkRange | null = null;
    if (corridor !== null) {
      const organizerLevel = await this.resolveOrganizerLevel(input);
      if (organizerLevel.state !== 'ok') {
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
      const current = await this.ratings.resolveCanonicalLevelByIdentity({
        clientId: input.clientId,
        phone: input.phone ?? ''
      });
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
