import { BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Header, Headers, HttpCode, HttpStatus, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import {
  GameEligibilityCode,
  GameEligibilityNetworkRange,
  GameEligibilityResult,
  GameRestrictionMode,
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_POLICY_CONTRACT_V1,
  LevelGameRangeState,
  expandGameRange,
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
    // An explicit null is not "absent": treating it as absent would silently route the
    // request to the legacy anchor branch.
    if (input.policyContract === null) {
      throw new BadRequestException({
        code: 'POLICY_CONTRACT_REQUIRED',
        message: 'policyContract must be level-game-corridor-v2 when the field is present'
      });
    }
    // v1 was the organizer-rating-anchor contract. It is retired explicitly: accepting it
    // (or silently answering it with v2) would mix two incompatible policy bases.
    if (input.policyContract === LEVEL_GAME_POLICY_CONTRACT_V1) {
      throw new BadRequestException({
        code: 'POLICY_CONTRACT_RETIRED',
        message:
          'level-game-corridor-v1 used the organizer rating anchor and is retired; ' +
          'use level-game-corridor-v2 with gameContext.rangeState/gameMin/gameMax'
      });
    }
    const d04Context = input.policyContract === LEVEL_GAME_POLICY_CONTRACT
      ? input.gameContext
      : undefined;
    if (input.policyContract === LEVEL_GAME_POLICY_CONTRACT) {
      if (!d04Context) throw new BadRequestException({ code: 'GAME_CONTEXT_REQUIRED' });
      this.assertRangeContext(input, d04Context);
    } else if (input.gameContext !== undefined) {
      // A D04 context without the explicit contract marker must not be answered by the
      // legacy branch: that would silently ignore the range and the range state.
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
      return this.evaluateRangePolicy(input, d04Context, resolved.mode, resolved.corridor, resolved.revision);
    }

    return this.evaluateLegacy(input, resolved.mode, resolved.corridor, resolved.revision);
  }

  /**
   * LEVEL-D04 v2 (owner correction 03.12.2026): the policy base is the organizer-saved
   * game range, not the organizer's personal rating. The configured network offsets widen
   * that range, the canonical scale clamps it, and the current level of the joining
   * participant decides the request.
   *
   * The organizer identity, the historical anchor and the current organizer rating are
   * deliberately absent from this path. There is no read of any identity except
   * input.clientId.
   */
  private async evaluateRangePolicy(
    input: EvaluateGameEligibilityDto,
    context: GameContextDto,
    mode: GameRestrictionMode,
    corridor: { lowerOffset: number; upperOffset: number } | null,
    policyRevision: number
  ): Promise<GameEligibilityResult> {
    const rangeState = context.rangeState as LevelGameRangeState;
    const gameRange: LevelRange | null =
      typeof context.gameMin === 'number' && typeof context.gameMax === 'number'
        ? { minLevel: context.gameMin, maxLevel: context.gameMax }
        : null;
    const result = (
      code: GameEligibilityCode,
      params: {
        level?: number | null;
        gameRange?: LevelRange | null;
        effectiveRange?: LevelRange | null;
        corridor?: { lowerOffset: number; upperOffset: number } | null;
        clampedLower?: boolean;
        clampedUpper?: boolean;
        corridorApplied?: boolean;
        reason?: string;
      } = {}
    ): GameEligibilityResult => {
      const allow =
        code === 'GUARD_DISABLED' ||
        code === 'UNRESTRICTED' ||
        code === 'ELIGIBLE' ||
        code === 'RANGE_VALIDATED';
      const echoedRange = params.gameRange === undefined ? gameRange : params.gameRange;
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
        // v2 has no individual-rule intersection and no organizer network range. Both
        // legacy fields are explicitly null so a reader cannot mistake them for v2 data.
        rule: null,
        networkRange: null,
        effectiveRange: params.effectiveRange ?? null,
        networkScope: 'ALL_STATIONS' as const,
        revision: policyRevision,
        policyRevision,
        player: params.level === null || params.level === undefined
          ? null
          : { level: params.level, grade: ratingNumericToGrade(params.level) as PlayerRatingGrade },
        evaluatedAt: new Date().toISOString(),
        policyContract: LEVEL_GAME_POLICY_CONTRACT,
        gameContextRevision: context.revision,
        mode,
        policySource: 'SETTINGS',
        corridorApplied: params.corridorApplied === true,
        gameRange: echoedRange,
        corridor: params.corridor ?? null,
        clampedLower: params.clampedLower === true,
        clampedUpper: params.clampedUpper === true,
        rangeState,
        ...(params.reason ? { reason: params.reason } : {})
      };
    };

    // Fresh trusted OFF removes the LEVEL veto entirely and must not read participant data
    // for LEVEL. The range echo is still returned so the writer can compare its own context.
    if (mode === 'OFF') {
      return result('GUARD_DISABLED', { corridorApplied: false });
    }

    // An unreadable persisted range is explicitly unresolved; it is not the same as
    // "no range" and must never be interpreted as an unrestricted game.
    if (rangeState === 'UNRESOLVED') {
      return result('SOURCE_UNAVAILABLE', { reason: 'GAME_RANGE_UNRESOLVED' });
    }

    // G02: a game with no saved range is unrestricted and keeps that agreed behaviour.
    // The network offsets do not invent a range and no organizer rating is used as a
    // fallback; the participant level is not read because there is nothing to compare.
    // This is checked before the corridor: an unrestricted game does not need a corridor.
    if (gameRange === null) {
      return result('UNRESTRICTED', { gameRange: null, corridorApplied: false });
    }

    if (corridor === null) {
      // A game with a saved range cannot be evaluated without the configured offsets.
      // ENFORCE without a corridor cannot be a documented admission; SHADOW observes the
      // same would-error without blocking the command.
      return result('SOURCE_UNAVAILABLE', { reason: 'GAME_CONTEXT_UNRESOLVED' });
    }

    const expansion = expandGameRange(gameRange.minLevel, gameRange.maxLevel, corridor);
    if (expansion === null) {
      // Defensive: the DTO/context validation already rejects malformed ranges.
      return result('SOURCE_UNAVAILABLE', { reason: 'GAME_RANGE_UNRESOLVED' });
    }
    const effectiveRange: LevelRange = { minLevel: expansion.minLevel, maxLevel: expansion.maxLevel };
    const echoedRange: LevelRange = { minLevel: expansion.gameMin, maxLevel: expansion.gameMax };
    const appliedCorridor = expansion.corridor;
    const common = {
      gameRange: echoedRange,
      effectiveRange,
      corridor: appliedCorridor,
      clampedLower: expansion.clampedLower,
      clampedUpper: expansion.clampedUpper,
      corridorApplied: true
    };

    // CREATE_GAME validates the selected range under the network policy; it does not
    // evaluate a participant. Using the creator's personal rating here would reintroduce
    // the organizer-rating gate the owner removed and could deny a valid 2..3 game to an
    // organizer who is not joining. Participant evaluation starts at JOIN/PROMOTE.
    if (input.action === 'CREATE_GAME') {
      return result('RANGE_VALIDATED', { ...common });
    }

    // The current canonical level of the joining participant is the only rating this
    // evaluator reads. A later rating change affects a later JOIN, never a stored decision.
    const participant = await this.resolveParticipantLevel(input);
    if (participant.state === 'missing') {
      return result('LEVEL_UNKNOWN', { ...common });
    }
    if (participant.state === 'conflict') {
      return result('LEVEL_IDENTITY_CONFLICT', { ...common });
    }
    if (participant.state === 'unavailable') {
      return result('SOURCE_UNAVAILABLE', { ...common });
    }
    const eligible =
      participant.level >= effectiveRange.minLevel && participant.level <= effectiveRange.maxLevel;
    return result(eligible ? 'ELIGIBLE' : 'OUT_OF_RANGE', {
      level: participant.level,
      ...common
    });
  }

  /** LEVEL-D04 v2 wire validation that cannot be expressed by the flat DTO validators. */
  private assertRangeContext(input: EvaluateGameEligibilityDto, context: GameContextDto): void {
    if (context.rangeState !== 'RESOLVED' && context.rangeState !== 'UNRESOLVED') {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message: 'gameContext.rangeState must be RESOLVED or UNRESOLVED'
      });
    }
    if (
      context.organizerClientId !== undefined ||
      context.anchor !== undefined ||
      context.individualRuleState !== undefined
    ) {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message:
          'level-game-corridor-v2 does not accept organizerClientId, anchor or individualRuleState; ' +
          'send gameContext.rangeState with gameMin/gameMax'
      });
    }
    if (input.organizerClientId !== undefined || input.organizerPhone !== undefined) {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message:
          'level-game-corridor-v2 does not accept top-level organizerClientId/organizerPhone; ' +
          'the joining participant is clientId'
      });
    }
    if (input.minLevel !== null || input.maxLevel !== null) {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message:
          'level-game-corridor-v2 carries the saved game range in gameContext.gameMin/gameMax; ' +
          'top-level minLevel/maxLevel are legacy only'
      });
    }
    if (context.gameMin === undefined || context.gameMax === undefined) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'gameContext.gameMin and gameContext.gameMax are required (null when absent)'
      });
    }
    const gameMin = context.gameMin;
    const gameMax = context.gameMax;
    if (gameMin === null && gameMax === null) {
      // RESOLVED/null/null is an unrestricted game (G02); UNRESOLVED/null/null is an
      // explicitly unreadable range. Both are valid wire shapes.
      return;
    }
    if (gameMin === null || gameMax === null) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'gameMin and gameMax must both be set or both be null'
      });
    }
    if (context.rangeState !== 'RESOLVED') {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message: 'UNRESOLVED must be sent with null gameMin/gameMax'
      });
    }
    if (gameMin > gameMax) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'gameMin must be less than or equal to gameMax'
      });
    }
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
