import { BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Header, Headers, HttpCode, HttpStatus, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { SkipAdminMutationAudit } from '../common/observability/admin-audit.decorator';
import { Roles } from '../common/rbac/roles.decorator';
import {
  GameAdmissionEcho,
  GameEligibilityCode,
  GameEligibilityNetworkRange,
  GameEligibilityResult,
  GameRestrictionMode,
  LEVEL_GAME_ADMISSION_PROOF_CONTRACT,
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
    // Legacy compatibility keeps its historical 400 for a malformed individual rule.
    // v2 uses the saved-range codes in assertRangeContext instead.
    if (
      input.policyContract === undefined &&
      input.gameContext === undefined &&
      ((input.minLevel === null) !== (input.maxLevel === null) ||
        (input.minLevel !== null && input.maxLevel !== null && input.minLevel > input.maxLevel))
    ) {
      throw new BadRequestException({ code: 'LEVEL_RULE_INVALID' });
    }
    // An explicit null is not "absent": treating it as absent would silently route the
    // request to the legacy anchor branch.
    if (input.policyContract === null) {
      throw new BadRequestException({
        code: 'POLICY_CONTRACT_REQUIRED',
        message: 'policyContract must be level-game-range-expansion-v2 when the field is present'
      });
    }
    // v1 was the organizer-rating-anchor contract. It is retired explicitly: accepting it
    // (or silently answering it with v2) would mix two incompatible policy bases.
    if (input.policyContract === LEVEL_GAME_POLICY_CONTRACT_V1) {
      throw new BadRequestException({
        code: 'POLICY_CONTRACT_RETIRED',
        message:
          'level-game-corridor-v1 used the organizer rating anchor and is retired; ' +
          'use level-game-range-expansion-v2 with saved minLevel/maxLevel and individualRuleState'
      });
    }
    if (
      input.policyContract !== undefined &&
      input.policyContract !== LEVEL_GAME_POLICY_CONTRACT
    ) {
      throw new BadRequestException({
        code: 'POLICY_CONTRACT_UNSUPPORTED',
        message:
          'Unknown policyContract; the only binding contract is ' +
          LEVEL_GAME_POLICY_CONTRACT
      });
    }
    const d04Context = input.policyContract === LEVEL_GAME_POLICY_CONTRACT
      ? input.gameContext
      : undefined;
    let admission: GameAdmissionEcho | null = null;
    if (input.policyContract === LEVEL_GAME_POLICY_CONTRACT) {
      if (!d04Context) throw new BadRequestException({ code: 'GAME_CONTEXT_REQUIRED' });
      this.assertRangeContext(input, d04Context);
      admission = this.verifyAdmissionContext(input, d04Context, expected);
    } else if (
      input.gameContext !== undefined ||
      (input.admissionContext !== undefined && input.admissionContext !== null)
    ) {
      // A D04/admission context without the explicit contract marker must not be answered
      // by the legacy branch: that would silently ignore the saved range and the D05
      // exception. This also prevents an admission context from reaching the legacy path.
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
      return this.evaluateRangePolicy(input, d04Context, resolved.mode, resolved.corridor, resolved.revision, admission);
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
    policyRevision: number,
    admission: GameAdmissionEcho | null
  ): Promise<GameEligibilityResult> {
    const rangeState = context.individualRuleState as LevelGameRangeState;
    const gameRange: LevelRange | null =
      typeof input.minLevel === 'number' && typeof input.maxLevel === 'number'
        ? { minLevel: input.minLevel, maxLevel: input.maxLevel }
        : null;
    const result = (
      code: GameEligibilityCode,
      params: {
        level?: number | null;
        rule?: LevelRange | null;
        networkRange?: GameEligibilityNetworkRange | null;
        corridorApplied?: boolean;
        reason?: string;
        admission?: GameAdmissionEcho | null;
      } = {}
    ): GameEligibilityResult => {
      const allow =
        code === 'GUARD_DISABLED' || code === 'UNRESTRICTED' || code === 'ELIGIBLE';
      const effective = params.rule ?? null;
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
        // v2 has no individual-rule intersection: rule is the effective expanded range and
        // networkRange is the same range as the compatible diagnostic envelope.
        rule: effective,
        networkRange: params.networkRange ?? null,
        effectiveRange: effective,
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
        individualRange: gameRange,
        individualRuleState: rangeState,
        anchor: null,
        ...(params.admission
          ? {
              admission: {
                kind: params.admission.kind,
                reference: params.admission.reference,
                verifiedAt: params.admission.verifiedAt
              }
            }
          : {}),
        ...(params.reason ? { reason: params.reason } : {})
      };
    };

    // Fresh trusted OFF removes the LEVEL veto entirely and must not read participant data
    // for LEVEL. The range echo is still returned so the writer can compare its own context.
    if (mode === 'OFF') {
      return result('GUARD_DISABLED', { corridorApplied: false });
    }

    // G02: a game with no saved range is unrestricted and keeps that agreed behaviour.
    // The network offsets do not invent a range and no organizer rating is used as a
    // fallback; the participant level is not read because there is nothing to compare.
    // Checked before the D05 exception because there is no LEVEL rule to exempt.
    if (rangeState === 'RESOLVED' && gameRange === null) {
      return result('UNRESTRICTED', { corridorApplied: false });
    }

    // D05 (owner 03.12.2026): a proved personal invitation and the promotion of an
    // already-accepted WAITLIST record are the only LEVEL exceptions. The trusted LK1
    // admission owner verified the grant/record and minted the HMAC proof; CUP confirms
    // the proof and never re-reads the participant level or re-applies the range veto.
    // Auth, ACL, capacity, queue order, payment and replay custody stay with the writer.
    if (admission !== null) {
      const expansion = rangeState === 'RESOLVED' && gameRange !== null && corridor !== null
        ? expandGameRange(gameRange.minLevel, gameRange.maxLevel, corridor)
        : null;
      return result('ELIGIBLE', {
        rule: expansion ? { minLevel: expansion.minLevel, maxLevel: expansion.maxLevel } : null,
        networkRange: expansion
          ? {
              organizerLevel: null,
              minLevel: expansion.minLevel,
              maxLevel: expansion.maxLevel,
              clampedLower: expansion.clampedLower,
              clampedUpper: expansion.clampedUpper
            }
          : null,
        // A zero-offset or changed corridor is echoed for audit; continuity is decided by
        // the accepted record, not by the new range/corridor.
        corridorApplied: expansion !== null,
        reason: admission.kind === 'PERSONAL_INVITE'
          ? 'PERSONAL_INVITE_LEVEL_EXEMPT'
          : 'ACCEPTED_WAITLIST_CONTINUITY',
        admission
      });
    }

    // An unreadable persisted range is explicitly unresolved; it is not the same as
    // "no range" and must never be interpreted as an unrestricted game. A proved D05
    // exception was returned above and is not vetoed by this state.
    if (rangeState === 'UNRESOLVED') {
      return result('SOURCE_UNAVAILABLE', { reason: 'GAME_RANGE_UNRESOLVED' });
    }

    // Defensive: after the G02 and UNRESOLVED branches a null range is unreachable.
    if (gameRange === null) {
      return result('SOURCE_UNAVAILABLE', { reason: 'GAME_RANGE_UNRESOLVED' });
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
    const networkRange: GameEligibilityNetworkRange = {
      organizerLevel: null,
      minLevel: expansion.minLevel,
      maxLevel: expansion.maxLevel,
      clampedLower: expansion.clampedLower,
      clampedUpper: expansion.clampedUpper
    };
    const common = {
      rule: effectiveRange,
      networkRange,
      corridorApplied: true
    };

    // CREATE_GAME validates the selected range under the network policy; it does not
    // evaluate a participant. Using the creator's personal rating here would reintroduce
    // the organizer-rating gate the owner removed and could deny a valid 2..3 game to an
    // organizer who is not joining. Participant evaluation starts at JOIN/PROMOTE.
    if (input.action === 'CREATE_GAME') {
      return result('ELIGIBLE', { ...common });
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

  /**
   * D05: confirms that the trusted LK1 admission owner verified a personal invitation or
   * the acceptance of a WAITLIST record for exactly this attempt. The proof is an
   * HMAC-SHA256 over a fixed canonical tuple with the server-only integration token; an
   * invitation id, a normal link or a client boolean alone is never accepted.
   *
   * The writer mints proof = hex(HMAC-SHA256(token, JSON.stringify([
   *   'level-game-admission-v1', tenantId, activityId, action, clientId, phone ?? '',
   *   minLevel, maxLevel, gameContext.revision, kind, reference, verifiedAt, requestId
   * ]))) with the same token as the x-cup-game-eligibility-token header.
   */
  private verifyAdmissionContext(
    input: EvaluateGameEligibilityDto,
    context: GameContextDto,
    token: string
  ): GameAdmissionEcho | null {
    const admission = input.admissionContext;
    if (admission === undefined || admission === null) {
      // A promotion must prove the accepted record; action=PROMOTE alone is not a
      // promotion. A normal JOIN may omit the exception and is evaluated by level.
      if (input.action === 'PROMOTE_GAME_WAITLIST') {
        throw new BadRequestException({
          code: 'ADMISSION_CONTEXT_REQUIRED',
          message:
            'PROMOTE_GAME_WAITLIST requires the accepted-waitlist admission context; ' +
            'the action alone does not continue an accepted record'
        });
      }
      return null;
    }
    if (input.action === 'CREATE_GAME') {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'CREATE_GAME cannot carry an admission context'
      });
    }
    if (admission.kind !== 'PERSONAL_INVITE' && admission.kind !== 'ACCEPTED_WAITLIST_PROMOTION') {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'admissionContext.kind must be PERSONAL_INVITE or ACCEPTED_WAITLIST_PROMOTION'
      });
    }
    if (admission.kind === 'PERSONAL_INVITE') {
      if (input.action !== 'JOIN_GAME') {
        throw new BadRequestException({
          code: 'ADMISSION_CONTEXT_INVALID',
          message: 'PERSONAL_INVITE is valid only for JOIN_GAME'
        });
      }
      // A personal invitation is bound to the invited phone; an anonymous invite let is
      // not a personal grant and must not reach the exception.
      if (typeof input.phone !== 'string' || !input.phone.trim()) {
        throw new BadRequestException({
          code: 'ADMISSION_CONTEXT_INVALID',
          message: 'PERSONAL_INVITE requires the invited phone on the request'
        });
      }
    } else if (input.action !== 'PROMOTE_GAME_WAITLIST') {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'ACCEPTED_WAITLIST_PROMOTION is valid only for PROMOTE_GAME_WAITLIST'
      });
    }
    if (
      typeof admission.reference !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,200}$/.test(admission.reference)
    ) {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'admissionContext.reference must be an opaque server reference'
      });
    }
    if (typeof admission.verifiedAt !== 'string') {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'admissionContext.verifiedAt must be a canonical UTC timestamp'
      });
    }
    // The timestamp participates in the signed tuple, so accept only the single
    // milliseconds form emitted by Date.prototype.toISOString(). Allowing both 20- and
    // 24-character encodings of one instant would create two valid proofs for one attempt.
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(admission.verifiedAt) ||
      !Number.isFinite(Date.parse(admission.verifiedAt)) ||
      new Date(admission.verifiedAt).toISOString() !== admission.verifiedAt
    ) {
      throw new BadRequestException({
        code: 'ADMISSION_CONTEXT_INVALID',
        message: 'admissionContext.verifiedAt must be a canonical UTC timestamp'
      });
    }
    const canonicalTuple = JSON.stringify([
      LEVEL_GAME_ADMISSION_PROOF_CONTRACT,
      input.tenantId,
      input.activityId,
      input.action,
      input.clientId,
      input.phone ?? '',
      input.minLevel,
      input.maxLevel,
      context.revision,
      admission.kind,
      admission.reference,
      admission.verifiedAt,
      input.requestId
    ]);
    const expectedProof = createHmac('sha256', token).update(canonicalTuple).digest();
    const providedProof =
      typeof admission.proof === 'string' && /^[a-f0-9]{64}$/.test(admission.proof)
        ? Buffer.from(admission.proof, 'hex')
        : null;
    if (
      providedProof === null ||
      providedProof.length !== expectedProof.length ||
      !timingSafeEqual(providedProof, expectedProof)
    ) {
      throw new BadRequestException({
        code: 'ADMISSION_PROOF_INVALID',
        message: 'The admission proof does not match this tenant/activity/participant/attempt'
      });
    }
    return {
      kind: admission.kind,
      reference: admission.reference,
      verifiedAt: admission.verifiedAt
    };
  }

  /** LEVEL-D04 v2 wire validation that cannot be expressed by the flat DTO validators. */
  private assertRangeContext(input: EvaluateGameEligibilityDto, context: GameContextDto): void {
    if (
      context.individualRuleState !== 'RESOLVED' &&
      context.individualRuleState !== 'UNRESOLVED'
    ) {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message: 'gameContext.individualRuleState must be RESOLVED or UNRESOLVED'
      });
    }
    // Top-level organizer fields belong to the legacy envelope; v2 uses context metadata.
    if (input.organizerClientId !== undefined || input.organizerPhone !== undefined) {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message:
          'level-game-range-expansion-v2 does not accept top-level organizerClientId/organizerPhone; ' +
          'the joining participant is clientId'
      });
    }
    if (input.minLevel === undefined || input.maxLevel === undefined) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'minLevel and maxLevel are required saved game bounds (null when absent)'
      });
    }
    if (input.minLevel === null && input.maxLevel === null) {
      // RESOLVED/null/null is an unrestricted game (G02); UNRESOLVED/null/null is an
      // explicitly unreadable range. Both are valid wire shapes.
      return;
    }
    if (input.minLevel === null || input.maxLevel === null) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'minLevel and maxLevel must both be set or both be null'
      });
    }
    if (context.individualRuleState !== 'RESOLVED') {
      throw new BadRequestException({
        code: 'GAME_CONTEXT_INVALID',
        message: 'UNRESOLVED must be sent with null minLevel/maxLevel placeholders'
      });
    }
    if (input.minLevel > input.maxLevel) {
      throw new BadRequestException({
        code: 'GAME_RANGE_INVALID',
        message: 'minLevel must be less than or equal to maxLevel'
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
    const rule = input.minLevel != null && input.maxLevel != null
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
