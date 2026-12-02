import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { RequestUser } from '../common/rbac/request-user.interface';
import { PlayerRatingGrade } from '../player-ratings/player-ratings.types';
import { PlayerRatingsService } from '../player-ratings/player-ratings.service';
import { EvaluateTrainingEligibilityDto } from './dto/evaluate-training-eligibility.dto';
import { ResetTrainingRestrictionDto } from './dto/reset-training-restriction.dto';
import { SetTrainingRestrictionDto } from './dto/set-training-restriction.dto';
import { TrainingRestrictionsRepository } from './training-restrictions.repository';
import { TrainingTypeCatalogService } from './training-type-catalog.service';
import {
  TRAINING_LEVEL_GRADE_BANDS,
  TRAINING_LEVEL_MAX,
  TRAINING_LEVEL_MIN,
  TRAINING_RESTRICTIONS_DEFAULT_LIMIT,
  TRAINING_RESTRICTIONS_MAX_LIMIT,
  TRAINING_RESTRICTIONS_SCHEMA_VERSION,
  TrainingEligibilityResult,
  TrainingLevelRange,
  TrainingLevelRuleDocument,
  TrainingLevelRuleEventDocument,
  TrainingRestrictionEventView,
  TrainingRestrictionRuleView,
  TrainingRestrictionsActor,
  TrainingRestrictionsOverview,
  TrainingRestrictionTypeView,
  normalizeTrainingLevel,
  readTrainingRestrictionsFlags,
  trainingGrade,
  trainingRestrictionsTenantId
} from './training-restrictions.types';

const INTEGRATION_TOKEN_MIN_LENGTH = 32;

export type TrainingRestrictionMutationResult = {
  changed: boolean;
  replayed: boolean;
  revision: number;
  typeId: number;
  rule: TrainingRestrictionRuleView | null;
  event: TrainingRestrictionEventView | null;
};

export type TrainingRestrictionEventsResult = {
  items: TrainingRestrictionEventView[];
  nextBefore: string | null;
};

@Injectable()
export class TrainingRestrictionsService implements OnModuleInit {
  private readonly logger = new Logger(TrainingRestrictionsService.name);
  private readonly tenantId = trainingRestrictionsTenantId();
  private readonly integrationToken = String(
    process.env.TRAINING_ELIGIBILITY_INTEGRATION_TOKEN ?? ''
  ).trim();

  constructor(
    private readonly repository: TrainingRestrictionsRepository,
    private readonly catalog: TrainingTypeCatalogService,
    private readonly playerRatings: PlayerRatingsService
  ) {}

  onModuleInit(): void {
    // Fail fast on an unparseable flag instead of silently disabling enforcement.
    const flags = readTrainingRestrictionsFlags();
    this.logger.log(
      `Training restrictions flags: admin=${flags.adminEnabled} guard=${flags.guardEnabled} shadow=${flags.shadow}`
    );
  }

  async overview(): Promise<TrainingRestrictionsOverview> {
    const [rules, meta] = await Promise.all([
      this.call(() => this.repository.listRules()),
      this.call(() => this.repository.meta())
    ]);
    const catalogResult = await this.catalog.getCatalog(false);
    const rulesByType = new Map(rules.map((rule) => [rule.typeId, rule]));
    const types: TrainingRestrictionTypeView[] = catalogResult.types.map((type) => {
      const rule = rulesByType.get(type.typeId) ?? null;
      rulesByType.delete(type.typeId);
      return {
        typeId: type.typeId,
        name: type.name,
        format: type.format,
        deleted: type.deleted,
        showToUser: type.showToUser,
        directionCount: type.directionCount,
        restricted: Boolean(rule),
        rule: rule ? this.toRuleView(rule) : null
      };
    });
    // Rules must stay visible even when their Viva type disappeared: a deleted or
    // renamed type must never be silently detached from its persisted rule. While the
    // catalog itself is unavailable, absence proves nothing, so the type is not marked deleted.
    const catalogUnavailable = catalogResult.view.source === 'UNAVAILABLE';
    for (const rule of rulesByType.values()) {
      types.push({
        typeId: rule.typeId,
        name: `Тип Viva #${rule.typeId}`,
        format: 'UNKNOWN',
        deleted: !catalogUnavailable,
        showToUser: false,
        directionCount: 0,
        restricted: true,
        rule: this.toRuleView(rule)
      });
    }
    types.sort((left, right) => left.name.localeCompare(right.name, 'ru') || left.typeId - right.typeId);
    return {
      schemaVersion: TRAINING_RESTRICTIONS_SCHEMA_VERSION,
      revision: meta.revision,
      tenantId: this.tenantId,
      scale: {
        min: TRAINING_LEVEL_MIN,
        max: TRAINING_LEVEL_MAX,
        grades: TRAINING_LEVEL_GRADE_BANDS.map((band) => band.grade),
        precision: 5
      },
      flags: readTrainingRestrictionsFlags(),
      catalog: catalogResult.view,
      types
    };
  }

  /**
   * LEVEL-02 RC-AUTH: «Обновить» is an explicit operator action, so it is the only
   * catalogue entry point that may acquire a Viva credential. Reads and the admission
   * guard stay strict and use only authorization the process already holds.
   */
  async refreshCatalog(): Promise<TrainingRestrictionsOverview> {
    await this.catalog.getCatalog(true, { allowCredentialIssue: true });
    return this.overview();
  }

  async setRange(
    typeId: number,
    dto: SetTrainingRestrictionDto,
    user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    const normalizedTypeId = this.normalizeTypeId(typeId);
    const minLevel = normalizeTrainingLevel(dto.minLevel);
    const maxLevel = normalizeTrainingLevel(dto.maxLevel);
    if (minLevel === null || maxLevel === null) {
      throw new BadRequestException({
        code: 'INVALID_TRAINING_LEVEL',
        message: `Training level must be between ${TRAINING_LEVEL_MIN} and ${TRAINING_LEVEL_MAX}`
      });
    }
    if (minLevel > maxLevel) {
      throw new BadRequestException({
        code: 'INVALID_TRAINING_RANGE',
        message: 'minLevel must not be greater than maxLevel'
      });
    }
    const reason = this.requireReason(dto.reason);
    const idempotencyKey = this.requireIdempotencyKey(dto.idempotencyKey);
    const expectedRevision = this.requireRevision(dto.expectedRevision);
    const actor = this.actorFromUser(user);

    const replayed = await this.call(() =>
      this.repository.eventByIdempotencyKey(idempotencyKey)
    );
    if (replayed) {
      return this.replayMutation(replayed, normalizedTypeId, 'SET');
    }

    await this.catalog.requireGroupType(normalizedTypeId);

    const meta = await this.call(() => this.repository.meta());
    if (meta.revision !== expectedRevision) {
      throw this.revisionConflict(meta.revision);
    }
    const current = await this.call(() => this.repository.ruleByTypeId(normalizedTypeId));
    if (current && current.minLevel === minLevel && current.maxLevel === maxLevel) {
      return {
        changed: false,
        replayed: false,
        revision: meta.revision,
        typeId: normalizedTypeId,
        rule: this.toRuleView(current),
        event: null
      };
    }

    const now = new Date().toISOString();
    const event: TrainingLevelRuleEventDocument = {
      id: `training_rule_evt:${randomUUID()}`,
      schemaVersion: TRAINING_RESTRICTIONS_SCHEMA_VERSION,
      typeId: normalizedTypeId,
      action: 'SET',
      before: current ? { minLevel: current.minLevel, maxLevel: current.maxLevel } : null,
      after: { minLevel, maxLevel },
      revisionBefore: meta.revision,
      revisionAfter: meta.revision + 1,
      occurredAt: now,
      actor,
      reason,
      idempotencyKey
    };
    const nextRule: TrainingLevelRuleDocument = {
      typeId: normalizedTypeId,
      minLevel,
      maxLevel,
      revision: event.revisionAfter,
      schemaVersion: TRAINING_RESTRICTIONS_SCHEMA_VERSION,
      updatedAt: now,
      updatedBy: actor,
      lastEventId: event.id
    };
    const applied = await this.call(() =>
      this.repository.applyRuleChange({
        event,
        nextRule,
        typeId: normalizedTypeId,
        expectedRevision,
        now
      })
    );
    if (applied === 'duplicate') {
      return this.replayDuplicate(idempotencyKey, normalizedTypeId, 'SET');
    }
    if (applied !== 'ok') {
      const latest = await this.call(() => this.repository.meta());
      throw this.revisionConflict(latest.revision);
    }
    return {
      changed: true,
      replayed: false,
      revision: event.revisionAfter,
      typeId: normalizedTypeId,
      rule: this.toRuleView(nextRule),
      event: this.toEventView(event)
    };
  }

  async resetRange(
    typeId: number,
    dto: ResetTrainingRestrictionDto,
    user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    const normalizedTypeId = this.normalizeTypeId(typeId);
    const reason = this.requireReason(dto.reason);
    const idempotencyKey = this.requireIdempotencyKey(dto.idempotencyKey);
    const expectedRevision = this.requireRevision(dto.expectedRevision);
    const actor = this.actorFromUser(user);

    const replayed = await this.call(() =>
      this.repository.eventByIdempotencyKey(idempotencyKey)
    );
    if (replayed) {
      return this.replayMutation(replayed, normalizedTypeId, 'RESET');
    }

    const meta = await this.call(() => this.repository.meta());
    if (meta.revision !== expectedRevision) {
      throw this.revisionConflict(meta.revision);
    }
    const current = await this.call(() => this.repository.ruleByTypeId(normalizedTypeId));
    if (!current) {
      throw new NotFoundException({
        code: 'TRAINING_RESTRICTION_NOT_FOUND',
        message: 'Training restriction is not configured for this Viva type'
      });
    }

    const now = new Date().toISOString();
    const event: TrainingLevelRuleEventDocument = {
      id: `training_rule_evt:${randomUUID()}`,
      schemaVersion: TRAINING_RESTRICTIONS_SCHEMA_VERSION,
      typeId: normalizedTypeId,
      action: 'RESET',
      before: { minLevel: current.minLevel, maxLevel: current.maxLevel },
      after: null,
      revisionBefore: meta.revision,
      revisionAfter: meta.revision + 1,
      occurredAt: now,
      actor,
      reason,
      idempotencyKey
    };
    const applied = await this.call(() =>
      this.repository.applyRuleChange({
        event,
        nextRule: null,
        typeId: normalizedTypeId,
        expectedRevision,
        now
      })
    );
    if (applied === 'duplicate') {
      return this.replayDuplicate(idempotencyKey, normalizedTypeId, 'RESET');
    }
    if (applied !== 'ok') {
      const latest = await this.call(() => this.repository.meta());
      throw this.revisionConflict(latest.revision);
    }
    return {
      changed: true,
      replayed: false,
      revision: event.revisionAfter,
      typeId: normalizedTypeId,
      rule: null,
      event: this.toEventView(event)
    };
  }

  async listEvents(input: {
    typeId?: number;
    before?: string;
    limit?: number;
  }): Promise<TrainingRestrictionEventsResult> {
    const limit = this.clampLimit(input.limit);
    const typeId = input.typeId === undefined ? undefined : this.normalizeTypeId(input.typeId);
    const cursor = this.parseEventCursor(input.before);
    const rows = await this.call(() =>
      this.repository.listEvents({ typeId, before: cursor, limit: limit + 1 })
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((event) => this.toEventView(event)),
      nextBefore: rows.length > limit && last ? `${last.occurredAt}|${last.id}` : null
    };
  }

  async assertIntegrationToken(provided: string | undefined): Promise<void> {
    if (this.integrationToken.length < INTEGRATION_TOKEN_MIN_LENGTH) {
      throw new ServiceUnavailableException({
        code: 'TRAINING_ELIGIBILITY_TOKEN_NOT_CONFIGURED',
        message: 'Training eligibility integration token is not configured'
      });
    }
    const candidate = String(provided ?? '').trim();
    if (!candidate) {
      throw new UnauthorizedException({
        code: 'TRAINING_ELIGIBILITY_UNAUTHORIZED',
        message: 'Training eligibility integration token is required'
      });
    }
    const expectedDigest = createHash('sha256').update(this.integrationToken).digest();
    const candidateDigest = createHash('sha256').update(candidate).digest();
    if (!timingSafeEqual(expectedDigest, candidateDigest)) {
      throw new UnauthorizedException({
        code: 'TRAINING_ELIGIBILITY_UNAUTHORIZED',
        message: 'Training eligibility integration token is invalid'
      });
    }
  }

  async evaluate(input: EvaluateTrainingEligibilityDto): Promise<TrainingEligibilityResult> {
    const flags = readTrainingRestrictionsFlags();
    const typeId = this.normalizeTypeId(input.vivaTypeId);
    const directionId = input.directionId === undefined ? null : this.normalizeTypeId(input.directionId);
    const clientId = String(input.clientId ?? '').trim() || undefined;
    const phone = String(input.phone ?? '').trim() || undefined;
    const requestId = String(input.requestId ?? '').trim() || null;
    if (!clientId && !phone) {
      throw new BadRequestException({
        code: 'PLAYER_IDENTITY_REQUIRED',
        message: 'clientId or phone is required to resolve the canonical level'
      });
    }
    if (!flags.guardEnabled && !flags.shadow) {
      return this.result({
        typeId,
        directionId,
        requestId,
        decision: 'ALLOW',
        code: 'GUARD_DISABLED',
        retryable: false,
        enforced: false,
        rule: null,
        level: null,
        flags
      });
    }

    // Resolve the server-owned Viva target before treating a missing rule as
    // unrestricted. A stale/absent catalog or an unknown/deleted type must fail
    // closed, never become an implicit ALLOW.
    const enforced = flags.guardEnabled && !flags.shadow;
    try {
      await this.catalog.requireAdmissionGroupType(typeId);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        return this.result({
          typeId,
          directionId,
          requestId,
          decision: 'DENY',
          code: 'SOURCE_UNAVAILABLE',
          retryable: true,
          enforced,
          rule: null,
          level: null,
          flags
        });
      }
      if (!enforced) {
        // Shadow/observation must stay non-blocking: a rejected target must not
        // surface as a transport error, because documented consumers fail closed
        // on non-200 and the booking would be blocked without an enforcing decision.
        this.logger.warn(
          `Training eligibility target rejected in shadow mode: type=${typeId} ` +
            `request=${requestId ?? 'none'} code=${this.errorCode(error)}`
        );
        return this.result({
          typeId,
          directionId,
          requestId,
          decision: 'DENY',
          code: 'SOURCE_UNAVAILABLE',
          retryable: false,
          enforced: false,
          rule: null,
          level: null,
          flags
        });
      }
      throw error;
    }

    let rule: TrainingLevelRuleDocument | null;
    try {
      rule = await this.call(() => this.repository.ruleByTypeId(typeId));
      if (rule !== null && (
        rule.typeId !== typeId ||
        rule.schemaVersion !== TRAINING_RESTRICTIONS_SCHEMA_VERSION ||
        typeof rule.minLevel !== 'number' ||
        typeof rule.maxLevel !== 'number' ||
        rule.minLevel !== normalizeTrainingLevel(rule.minLevel) ||
        rule.maxLevel !== normalizeTrainingLevel(rule.maxLevel) ||
        rule.minLevel > rule.maxLevel
      )) {
        throw new ServiceUnavailableException({
          code: 'TRAINING_RULE_INVALID',
          message: 'Stored training restriction rule is not a valid canonical range'
        });
      }
    } catch (error) {
      this.logger.warn(`Training eligibility rule read failed: ${this.summarizeError(error)}`);
      return this.result({
        typeId,
        directionId,
        requestId,
        decision: 'DENY',
        code: 'SOURCE_UNAVAILABLE',
        retryable: true,
        enforced: flags.guardEnabled && !flags.shadow,
        rule: null,
        level: null,
        flags
      });
    }

    if (!rule) {
      return this.result({
        typeId,
        directionId,
        requestId,
        decision: 'ALLOW',
        code: 'UNRESTRICTED',
        retryable: false,
        enforced: flags.guardEnabled && !flags.shadow,
        rule: null,
        level: null,
        flags
      });
    }

    const range: TrainingLevelRange = { minLevel: rule.minLevel, maxLevel: rule.maxLevel };
    let level: { ratingNumeric: number } | null;
    try {
      level = await this.playerRatings.resolveCanonicalLevelByIdentity({ clientId, phone: phone ?? '' });
    } catch (error) {
      const conflict = error instanceof ConflictException;
      this.logger.warn(`Training eligibility level read failed: ${this.summarizeError(error)}`);
      return this.result({
        typeId,
        directionId,
        requestId,
        decision: 'DENY',
        code: conflict ? 'LEVEL_IDENTITY_CONFLICT' : 'SOURCE_UNAVAILABLE',
        retryable: !conflict,
        enforced: flags.guardEnabled && !flags.shadow,
        rule: range,
        level: null,
        flags
      });
    }

    if (!level) {
      return this.result({
        typeId,
        directionId,
        requestId,
        decision: 'DENY',
        code: 'LEVEL_UNKNOWN',
        retryable: false,
        enforced: flags.guardEnabled && !flags.shadow,
        rule: range,
        level: null,
        flags
      });
    }

    const inRange = level.ratingNumeric >= rule.minLevel && level.ratingNumeric <= rule.maxLevel;
    return this.result({
      typeId,
      directionId,
      requestId,
      decision: inRange ? 'ALLOW' : 'DENY',
      code: inRange ? 'ELIGIBLE' : 'OUT_OF_RANGE',
      retryable: false,
      enforced: flags.guardEnabled && !flags.shadow,
      rule: range,
      level: level.ratingNumeric,
      flags
    });
  }

  private result(input: {
    typeId: number;
    directionId: number | null;
    requestId: string | null;
    decision: 'ALLOW' | 'DENY';
    code: TrainingEligibilityResult['code'];
    retryable: boolean;
    enforced: boolean;
    rule: TrainingLevelRange | null;
    level: number | null;
    flags: { shadow: boolean };
  }): TrainingEligibilityResult {
    return {
      schemaVersion: TRAINING_RESTRICTIONS_SCHEMA_VERSION,
      requestId: input.requestId,
      tenantId: this.tenantId,
      typeId: input.typeId,
      directionId: input.directionId,
      decision: input.decision,
      code: input.code,
      retryable: input.retryable,
      enforced: input.enforced,
      shadow: input.flags.shadow,
      rule: input.rule,
      player: input.level === null
        ? null
        : { level: input.level, grade: trainingGrade(input.level) as PlayerRatingGrade },
      evaluatedAt: new Date().toISOString()
    };
  }

  private async replayDuplicate(
    idempotencyKey: string,
    typeId: number,
    action: 'SET' | 'RESET'
  ): Promise<TrainingRestrictionMutationResult> {
    const existing = await this.call(() =>
      this.repository.eventByIdempotencyKey(idempotencyKey)
    );
    if (!existing) {
      throw new ServiceUnavailableException({
        code: 'TRAINING_RESTRICTIONS_WRITE_RACE',
        message: 'Concurrent training restriction write has no readable event yet'
      });
    }
    return this.replayMutation(existing, typeId, action);
  }

  private replayMutation(
    event: TrainingLevelRuleEventDocument,
    typeId: number,
    action: 'SET' | 'RESET'
  ): TrainingRestrictionMutationResult {
    if (event.typeId !== typeId || event.action !== action) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency key belongs to a different restriction change'
      });
    }
    const rule = event.after
      ? this.toRuleView({
          typeId: event.typeId,
          minLevel: event.after.minLevel,
          maxLevel: event.after.maxLevel,
          revision: event.revisionAfter,
          schemaVersion: event.schemaVersion,
          updatedAt: event.occurredAt,
          updatedBy: event.actor,
          lastEventId: event.id
        })
      : null;
    return {
      changed: false,
      replayed: true,
      revision: event.revisionAfter,
      typeId: event.typeId,
      rule,
      event: this.toEventView(event)
    };
  }

  private toRuleView(rule: TrainingLevelRuleDocument): TrainingRestrictionRuleView {
    return {
      minLevel: rule.minLevel,
      maxLevel: rule.maxLevel,
      minGrade: trainingGrade(rule.minLevel) as TrainingRestrictionRuleView['minGrade'],
      maxGrade: trainingGrade(rule.maxLevel) as TrainingRestrictionRuleView['maxGrade'],
      revision: rule.revision,
      updatedAt: rule.updatedAt,
      updatedBy: rule.updatedBy
    };
  }

  private toEventView(event: TrainingLevelRuleEventDocument): TrainingRestrictionEventView {
    return {
      id: event.id,
      typeId: event.typeId,
      action: event.action,
      before: event.before,
      after: event.after,
      revisionBefore: event.revisionBefore,
      revisionAfter: event.revisionAfter,
      occurredAt: event.occurredAt,
      actor: event.actor,
      reason: event.reason
    };
  }

  private actorFromUser(user?: RequestUser): TrainingRestrictionsActor {
    return {
      id: String(user?.id ?? 'unknown').trim() || 'unknown',
      ...(user?.login ? { login: user.login } : {}),
      ...(user?.title ? { title: user.title } : {}),
      ...(user?.roles?.length ? { roles: [...user.roles] } : {})
    };
  }

  private normalizeTypeId(value: unknown): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isInteger(numeric)) {
      throw new BadRequestException({ code: 'INVALID_VIVA_TYPE_ID', message: 'Viva type id must be a positive integer' });
    }
    return numeric;
  }

  private requireReason(value: unknown): string {
    const reason = String(value ?? '').trim();
    if (reason.length < 10) {
      throw new BadRequestException({ code: 'REASON_REQUIRED', message: 'reason must contain at least 10 characters' });
    }
    return reason;
  }

  private requireIdempotencyKey(value: unknown): string {
    const key = String(value ?? '').trim();
    if (key.length < 12 || key.length > 200) {
      throw new BadRequestException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'idempotencyKey must contain 12 to 200 characters'
      });
    }
    return key;
  }

  private requireRevision(value: unknown): number {
    const revision = Number(value);
    if (!Number.isFinite(revision) || revision < 0 || !Number.isInteger(revision)) {
      throw new BadRequestException({ code: 'INVALID_REVISION', message: 'expectedRevision must be a non-negative integer' });
    }
    return revision;
  }

  private revisionConflict(currentRevision: number): ConflictException {
    return new ConflictException({
      code: 'TRAINING_RULE_REVISION_CONFLICT',
      message: 'Training restriction rules changed since they were loaded',
      currentRevision
    });
  }

  private parseEventCursor(value: unknown): { at: string; id?: string } | undefined {
    const raw = String(value ?? '').trim();
    if (!raw) return undefined;
    const separator = raw.indexOf('|');
    const at = separator >= 0 ? raw.slice(0, separator) : raw;
    const id = separator >= 0 ? raw.slice(separator + 1).trim() : '';
    if (!at || Number.isNaN(Date.parse(at))) {
      throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'before must be an ISO timestamp cursor' });
    }
    return id ? { at, id } : { at };
  }

  private clampLimit(value: unknown): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return TRAINING_RESTRICTIONS_DEFAULT_LIMIT;
    return Math.min(TRAINING_RESTRICTIONS_MAX_LIMIT, Math.trunc(parsed));
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      await this.repository.connect();
      return await fn();
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof ConflictException ||
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (
        String((error as Error)?.message ?? '').includes('Transaction numbers are only allowed') ||
        String((error as Error)?.message ?? '').includes('replica set')
      ) {
        throw new ServiceUnavailableException({
          code: 'TRAINING_RESTRICTIONS_TRANSACTION_REQUIRED',
          message: 'Training restriction changes require MongoDB transactions'
        });
      }
      this.logger.error(`Training restrictions storage failed: ${this.summarizeError(error)}`);
      throw new ServiceUnavailableException({
        code: 'TRAINING_RESTRICTIONS_STORE_UNAVAILABLE',
        message: 'Training restrictions storage is unavailable'
      });
    }
  }

  private summarizeError(error: unknown): string {
    if (error instanceof Error) return error.name;
    return typeof error;
  }

  private errorCode(error: unknown): string {
    const response = (error as { getResponse?: () => unknown })?.getResponse?.();
    if (response && typeof response === 'object' && 'code' in response) {
      return String((response as { code: unknown }).code);
    }
    return this.summarizeError(error);
  }
}
