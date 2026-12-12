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
import { TrainingTypeCatalogResult, TrainingTypeCatalogService } from './training-type-catalog.service';
import {
  TRAINING_DIRECTION_RULE_SCHEMA_VERSION,
  TRAINING_DIRECTION_TARGET_SCOPE,
  TRAINING_ELIGIBILITY_DIRECTION_WIRE_VERSION,
  TRAINING_ELIGIBILITY_LEGACY_WIRE_VERSION,
  TRAINING_LEVEL_GRADE_BANDS,
  TRAINING_LEVEL_MAX,
  TRAINING_LEVEL_MIN,
  TRAINING_RESTRICTIONS_DEFAULT_LIMIT,
  TRAINING_RESTRICTIONS_MAX_LIMIT,
  TRAINING_RESTRICTIONS_OVERVIEW_SCHEMA_VERSION,
  TrainingDirectionCatalogEntry,
  TrainingDirectionKey,
  TrainingDirectionRuleDocument,
  TrainingDirectionRuleEventDocument,
  TrainingEligibilityResult,
  TrainingEligibilityWireContract,
  TrainingLevelRange,
  TrainingLevelRuleDocument,
  TrainingLevelRuleEventDocument,
  TrainingRestrictionDirectionView,
  TrainingRestrictionEventView,
  TrainingRestrictionRuleView,
  TrainingRestrictionsActor,
  TrainingRestrictionsOverview,
  TrainingRestrictionTypeView,
  normalizeTrainingIdentifier,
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
  directionId: number;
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
    return this.buildOverview(await this.catalog.getCatalog());
  }

  private async buildOverview(catalogResult: TrainingTypeCatalogResult): Promise<TrainingRestrictionsOverview> {
    const [directionRules, legacyRules, meta] = await Promise.all([
      this.call(() => this.repository.listDirectionRules(this.tenantId)),
      this.call(() => this.repository.listRules()),
      this.call(() => this.repository.meta())
    ]);
    const rulesByType = new Map<number, TrainingDirectionRuleDocument[]>();
    for (const rule of directionRules) {
      const bucket = rulesByType.get(rule.typeId) ?? [];
      bucket.push(rule);
      rulesByType.set(rule.typeId, bucket);
    }
    const legacyByType = new Map(legacyRules.map((rule) => [rule.typeId, rule]));
    const types: TrainingRestrictionTypeView[] = catalogResult.types.map((type) => {
      const typeRules = rulesByType.get(type.typeId) ?? [];
      rulesByType.delete(type.typeId);
      const legacy = legacyByType.get(type.typeId) ?? null;
      legacyByType.delete(type.typeId);
      return this.buildTypeView(type, typeRules, legacy);
    });
    const catalogUnavailable = catalogResult.view.source === 'UNAVAILABLE';
    // A rule must stay visible when its type or direction disappeared: deletion or a
    // failed catalogue refresh must never silently detach persisted settings.
    for (const [typeId, typeRules] of rulesByType) {
      const legacy = legacyByType.get(typeId) ?? null;
      legacyByType.delete(typeId);
      types.push(this.buildOrphanTypeView(typeId, typeRules, legacy, catalogUnavailable));
    }
    for (const [typeId, legacy] of legacyByType) {
      types.push(this.buildOrphanTypeView(typeId, [], legacy, catalogUnavailable));
    }
    types.sort((left, right) => left.name.localeCompare(right.name, 'ru') || left.typeId - right.typeId);
    return {
      schemaVersion: TRAINING_RESTRICTIONS_OVERVIEW_SCHEMA_VERSION,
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

  private buildTypeView(
    type: TrainingTypeCatalogResult['types'][number],
    rules: TrainingDirectionRuleDocument[],
    legacy: TrainingLevelRuleDocument | null
  ): TrainingRestrictionTypeView {
    const directionsAvailable = Array.isArray(type.directions);
    const catalogDirections: TrainingDirectionCatalogEntry[] = directionsAvailable
      ? type.directions as TrainingDirectionCatalogEntry[]
      : [];
    const byDirection = new Map(rules.map((rule) => [rule.directionId, rule]));
    const directions: TrainingRestrictionDirectionView[] = catalogDirections.map((direction) => {
      const rule = byDirection.get(direction.directionId) ?? null;
      byDirection.delete(direction.directionId);
      return this.toDirectionView(direction, rule, true);
    });
    for (const rule of byDirection.values()) {
      directions.push(this.toDirectionView({
        directionId: rule.directionId,
        name: `Направление Viva #${rule.directionId}`,
        deleted: true
      }, rule, false));
    }
    directions.sort(
      (left, right) => left.name.localeCompare(right.name, 'ru') || left.directionId - right.directionId
    );
    const legacyRule = legacy ? this.toRuleView(legacy) : null;
    const restrictedDirectionCount = directions.filter((direction) => direction.restricted).length;
    return {
      typeId: type.typeId,
      name: type.name,
      format: type.format,
      deleted: type.deleted,
      showToUser: type.showToUser,
      directionCount: directionsAvailable ? catalogDirections.length : type.directionCount,
      directionsAvailable,
      // Only direction-scoped rules are enforced. A legacy category rule is exposed
      // through legacyRule (and the UI badge) but must not look effective.
      restricted: restrictedDirectionCount > 0,
      restrictedDirectionCount,
      rule: legacyRule,
      legacyRule,
      directions
    };
  }

  private buildOrphanTypeView(
    typeId: number,
    rules: TrainingDirectionRuleDocument[],
    legacy: TrainingLevelRuleDocument | null,
    catalogUnavailable: boolean
  ): TrainingRestrictionTypeView {
    const directions = rules
      .map((rule) => this.toDirectionView({
        directionId: rule.directionId,
        name: `Направление Viva #${rule.directionId}`,
        deleted: true
      }, rule, false))
      .sort((left, right) => left.directionId - right.directionId);
    const legacyRule = legacy ? this.toRuleView(legacy) : null;
    return {
      typeId,
      name: `Тип Viva #${typeId}`,
      format: 'UNKNOWN',
      deleted: !catalogUnavailable,
      showToUser: false,
      directionCount: 0,
      directionsAvailable: false,
      restricted: directions.length > 0,
      restrictedDirectionCount: directions.length,
      rule: legacyRule,
      legacyRule,
      directions
    };
  }

  private toDirectionView(
    direction: TrainingDirectionCatalogEntry,
    rule: TrainingDirectionRuleDocument | null,
    catalogued: boolean
  ): TrainingRestrictionDirectionView {
    return {
      directionId: direction.directionId,
      name: direction.name,
      deleted: direction.deleted,
      catalogued,
      restricted: Boolean(rule),
      rule: rule ? this.toRuleView(rule) : null
    };
  }

  async refreshCatalog(): Promise<TrainingRestrictionsOverview> {
    return this.buildOverview(await this.catalog.refreshCatalog());
  }

  async setDirectionRange(
    typeId: number,
    directionId: number,
    dto: SetTrainingRestrictionDto,
    user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    const normalizedTypeId = this.normalizeTypeId(typeId);
    const normalizedDirectionId = this.normalizeDirectionId(directionId);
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
    const key: TrainingDirectionKey = {
      tenantId: this.tenantId,
      typeId: normalizedTypeId,
      directionId: normalizedDirectionId
    };

    const replayed = await this.call(() =>
      this.repository.directionEventByIdempotencyKey(this.tenantId, idempotencyKey)
    );
    if (replayed) {
      return this.replayMutation(replayed, key, 'SET');
    }

    await this.catalog.requireGroupDirection(normalizedTypeId, normalizedDirectionId);

    const meta = await this.call(() => this.repository.meta());
    if (meta.revision !== expectedRevision) {
      throw this.revisionConflict(meta.revision);
    }
    const current = await this.call(() => this.repository.directionRule(key));
    if (current && current.minLevel === minLevel && current.maxLevel === maxLevel) {
      return {
        changed: false,
        replayed: false,
        revision: meta.revision,
        typeId: normalizedTypeId,
        directionId: normalizedDirectionId,
        rule: this.toRuleView(current),
        event: null
      };
    }

    const now = new Date().toISOString();
    const event: TrainingDirectionRuleEventDocument = {
      id: `training_direction_rule_evt:${randomUUID()}`,
      schemaVersion: TRAINING_DIRECTION_RULE_SCHEMA_VERSION,
      tenantId: this.tenantId,
      typeId: normalizedTypeId,
      directionId: normalizedDirectionId,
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
    const nextRule: TrainingDirectionRuleDocument = {
      tenantId: this.tenantId,
      typeId: normalizedTypeId,
      directionId: normalizedDirectionId,
      minLevel,
      maxLevel,
      revision: event.revisionAfter,
      schemaVersion: TRAINING_DIRECTION_RULE_SCHEMA_VERSION,
      updatedAt: now,
      updatedBy: actor,
      lastEventId: event.id
    };
    const applied = await this.call(() =>
      this.repository.applyDirectionRuleChange({
        event,
        nextRule,
        key,
        expectedRevision,
        now
      })
    );
    if (applied === 'duplicate') {
      return this.replayDuplicate(idempotencyKey, key, 'SET');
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
      directionId: normalizedDirectionId,
      rule: this.toRuleView(nextRule),
      event: this.toDirectionEventView(event)
    };
  }

  async resetDirectionRange(
    typeId: number,
    directionId: number,
    dto: ResetTrainingRestrictionDto,
    user?: RequestUser
  ): Promise<TrainingRestrictionMutationResult> {
    const normalizedTypeId = this.normalizeTypeId(typeId);
    const normalizedDirectionId = this.normalizeDirectionId(directionId);
    const reason = this.requireReason(dto.reason);
    const idempotencyKey = this.requireIdempotencyKey(dto.idempotencyKey);
    const expectedRevision = this.requireRevision(dto.expectedRevision);
    const actor = this.actorFromUser(user);
    const key: TrainingDirectionKey = {
      tenantId: this.tenantId,
      typeId: normalizedTypeId,
      directionId: normalizedDirectionId
    };

    const replayed = await this.call(() =>
      this.repository.directionEventByIdempotencyKey(this.tenantId, idempotencyKey)
    );
    if (replayed) {
      return this.replayMutation(replayed, key, 'RESET');
    }

    const meta = await this.call(() => this.repository.meta());
    if (meta.revision !== expectedRevision) {
      throw this.revisionConflict(meta.revision);
    }
    const current = await this.call(() => this.repository.directionRule(key));
    if (!current) {
      throw new NotFoundException({
        code: 'TRAINING_RESTRICTION_NOT_FOUND',
        message: 'Training restriction is not configured for this Viva direction'
      });
    }

    const now = new Date().toISOString();
    const event: TrainingDirectionRuleEventDocument = {
      id: `training_direction_rule_evt:${randomUUID()}`,
      schemaVersion: TRAINING_DIRECTION_RULE_SCHEMA_VERSION,
      tenantId: this.tenantId,
      typeId: normalizedTypeId,
      directionId: normalizedDirectionId,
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
      this.repository.applyDirectionRuleChange({
        event,
        nextRule: null,
        key,
        expectedRevision,
        now
      })
    );
    if (applied === 'duplicate') {
      return this.replayDuplicate(idempotencyKey, key, 'RESET');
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
      directionId: normalizedDirectionId,
      rule: null,
      event: this.toDirectionEventView(event)
    };
  }

  async listEvents(input: {
    typeId?: number;
    directionId?: number;
    before?: string;
    limit?: number;
  }): Promise<TrainingRestrictionEventsResult> {
    const limit = this.clampLimit(input.limit);
    const typeId = input.typeId === undefined ? undefined : this.normalizeTypeId(input.typeId);
    const directionId = input.directionId === undefined
      ? undefined
      : this.normalizeDirectionId(input.directionId);
    const cursor = this.parseEventCursor(input.before);
    const [legacyRows, directionRows] = await Promise.all([
      directionId === undefined
        ? this.call(() => this.repository.listEvents({ typeId, before: cursor, limit: limit + 1 }))
        : Promise.resolve([]),
      this.call(() => this.repository.listDirectionEvents({
        tenantId: this.tenantId,
        typeId,
        directionId,
        before: cursor,
        limit: limit + 1
      }))
    ]);
    const merged = [
      ...legacyRows.map((event) => this.toLegacyEventView(event)),
      ...directionRows.map((event) => this.toDirectionEventView(event))
    ].sort((left, right) =>
      right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id)
    );
    const page = merged.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page,
      nextBefore: merged.length > limit && last ? `${last.occurredAt}|${last.id}` : null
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
    const wire: TrainingEligibilityWireContract = input.targetScope === TRAINING_DIRECTION_TARGET_SCOPE
      ? { schemaVersion: TRAINING_ELIGIBILITY_DIRECTION_WIRE_VERSION, targetScope: TRAINING_DIRECTION_TARGET_SCOPE }
      : { schemaVersion: TRAINING_ELIGIBILITY_LEGACY_WIRE_VERSION };
    const typeId = this.normalizeTypeId(input.vivaTypeId);
    const directionId = input.directionId === undefined
      ? null
      : this.normalizeDirectionId(input.directionId);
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
      return this.result(wire, {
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
    // A category rule must never stand in for a missing direction. The caller must
    // pass the server-owned exercise direction; without it the decision fails closed.
    if (directionId === null) {
      return this.result(wire, {
        typeId,
        directionId: null,
        requestId,
        decision: 'DENY',
        code: 'DIRECTION_REQUIRED',
        retryable: false,
        enforced: flags.guardEnabled && !flags.shadow,
        rule: null,
        level: null,
        flags
      });
    }

    const enforced = flags.guardEnabled && !flags.shadow;
    // Resolve the exact (type, direction) target before treating a missing rule as
    // unrestricted. A stale/absent catalogue or an unknown/deleted direction must
    // fail closed, never become an implicit ALLOW.
    try {
      await this.catalog.requireAdmissionGroupDirection(typeId, directionId);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) {
        return this.result(wire, {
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
            `direction=${directionId} request=${requestId ?? 'none'} code=${this.errorCode(error)}`
        );
        return this.result(wire, {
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

    let rule: TrainingDirectionRuleDocument | null;
    const key: TrainingDirectionKey = { tenantId: this.tenantId, typeId, directionId };
    try {
      rule = await this.call(() => this.repository.directionRule(key));
      if (rule !== null && !this.isValidDirectionRule(rule, key)) {
        throw new ServiceUnavailableException({
          code: 'TRAINING_RULE_INVALID',
          message: 'Stored training restriction rule is not a valid direction rule'
        });
      }
    } catch (error) {
      this.logger.warn(`Training eligibility rule read failed: ${this.summarizeError(error)}`);
      return this.result(wire, {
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

    if (!rule) {
      return this.result(wire, {
        typeId,
        directionId,
        requestId,
        decision: 'ALLOW',
        code: 'UNRESTRICTED',
        retryable: false,
        enforced,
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
      return this.result(wire, {
        typeId,
        directionId,
        requestId,
        decision: 'DENY',
        code: conflict ? 'LEVEL_IDENTITY_CONFLICT' : 'SOURCE_UNAVAILABLE',
        retryable: !conflict,
        enforced,
        rule: range,
        level: null,
        flags
      });
    }

    if (!level) {
      return this.result(wire, {
        typeId,
        directionId,
        requestId,
        decision: 'DENY',
        code: 'LEVEL_UNKNOWN',
        retryable: false,
        enforced,
        rule: range,
        level: null,
        flags
      });
    }

    const inRange = level.ratingNumeric >= rule.minLevel && level.ratingNumeric <= rule.maxLevel;
    return this.result(wire, {
      typeId,
      directionId,
      requestId,
      decision: inRange ? 'ALLOW' : 'DENY',
      code: inRange ? 'ELIGIBLE' : 'OUT_OF_RANGE',
      retryable: false,
      enforced,
      rule: range,
      level: level.ratingNumeric,
      flags
    });
  }

  private isValidDirectionRule(rule: TrainingDirectionRuleDocument, key: TrainingDirectionKey): boolean {
    return rule.tenantId === key.tenantId
      && rule.typeId === key.typeId
      && rule.directionId === key.directionId
      && rule.schemaVersion === TRAINING_DIRECTION_RULE_SCHEMA_VERSION
      && typeof rule.minLevel === 'number'
      && typeof rule.maxLevel === 'number'
      && rule.minLevel === normalizeTrainingLevel(rule.minLevel)
      && rule.maxLevel === normalizeTrainingLevel(rule.maxLevel)
      && rule.minLevel <= rule.maxLevel;
  }

  private result(wire: TrainingEligibilityWireContract, input: {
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
      ...wire,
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
    key: TrainingDirectionKey,
    action: 'SET' | 'RESET'
  ): Promise<TrainingRestrictionMutationResult> {
    const existing = await this.call(() =>
      this.repository.directionEventByIdempotencyKey(key.tenantId, idempotencyKey)
    );
    if (!existing) {
      throw new ServiceUnavailableException({
        code: 'TRAINING_RESTRICTIONS_WRITE_RACE',
        message: 'Concurrent training restriction write has no readable event yet'
      });
    }
    return this.replayMutation(existing, key, action);
  }

  private replayMutation(
    event: TrainingDirectionRuleEventDocument,
    key: TrainingDirectionKey,
    action: 'SET' | 'RESET'
  ): TrainingRestrictionMutationResult {
    if (
      event.tenantId !== key.tenantId ||
      event.typeId !== key.typeId ||
      event.directionId !== key.directionId ||
      event.action !== action
    ) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency key belongs to a different restriction change'
      });
    }
    const rule = event.after
      ? this.toRuleView({
          tenantId: event.tenantId,
          typeId: event.typeId,
          directionId: event.directionId,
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
      directionId: event.directionId,
      rule,
      event: this.toDirectionEventView(event)
    };
  }

  private toRuleView(rule: TrainingLevelRuleDocument | TrainingDirectionRuleDocument): TrainingRestrictionRuleView {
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

  private toLegacyEventView(event: TrainingLevelRuleEventDocument): TrainingRestrictionEventView {
    return {
      id: event.id,
      scope: 'TYPE',
      tenantId: null,
      typeId: event.typeId,
      directionId: null,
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

  private toDirectionEventView(event: TrainingDirectionRuleEventDocument): TrainingRestrictionEventView {
    return {
      id: event.id,
      scope: 'DIRECTION',
      tenantId: event.tenantId,
      typeId: event.typeId,
      directionId: event.directionId,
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
    const numeric = normalizeTrainingIdentifier(value);
    if (numeric === null) {
      throw new BadRequestException({ code: 'INVALID_VIVA_TYPE_ID', message: 'Viva type id must be a positive integer' });
    }
    return numeric;
  }

  private normalizeDirectionId(value: unknown): number {
    const numeric = normalizeTrainingIdentifier(value);
    if (numeric === null) {
      throw new BadRequestException({
        code: 'INVALID_VIVA_DIRECTION_ID',
        message: 'Viva direction id must be a positive integer'
      });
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
