import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { isMongoIndexReadinessError } from '../common/mongo-index.guard';
import { RequestUser } from '../common/rbac/request-user.interface';
import { UpdateGameRestrictionsDto } from './dto/update-game-restrictions.dto';
import { GameRestrictionsRepository } from './game-restrictions.repository';
import {
  GAME_LEVEL_GRADE_BANDS,
  GAME_LEVEL_MAX,
  GAME_LEVEL_MIN,
  GAME_LEVEL_PRECISION,
  GAME_RESTRICTIONS_DEFAULT_LIMIT,
  GAME_RESTRICTIONS_MAX_LIMIT,
  GAME_RESTRICTIONS_REASON_MIN_LENGTH,
  GAME_RESTRICTIONS_SCHEMA_VERSION,
  GAME_RESTRICTIONS_SETTINGS_ID,
  GAME_RESTRICTION_MODES,
  GameCorridorRange,
  GameGuardModeResolution,
  GameGuardSettingsResolution,
  GameLevelCorridor,
  GameRestrictionMode,
  GameRestrictionsActor,
  GameRestrictionsEventDocument,
  GameRestrictionsEventView,
  GameRestrictionsEventsResult,
  GameRestrictionsMutationResult,
  GameRestrictionsOverview,
  GameRestrictionsRulesResult,
  GameRestrictionsSettingsDocument,
  GameRestrictionsSettingsView,
  gameCorridorRange,
  gameRestrictionsTenantId,
  isGameRestrictionMode,
  normalizeCorridorOffset,
  readGameEnvironmentMode,
  readGameRestrictionsAdminEnabled,
  sameCorridor
} from './game-restrictions.types';

const INTEGRATION_TOKEN_MIN_LENGTH = 32;
const MODE_CACHE_TTL_MS = 2000;

@Injectable()
export class GameRestrictionsService implements OnModuleInit {
  private readonly logger = new Logger(GameRestrictionsService.name);
  private readonly tenantId = gameRestrictionsTenantId();
  private readonly integrationToken = String(
    process.env.GAME_RESTRICTIONS_INTEGRATION_TOKEN ?? ''
  ).trim();
  private modeCache?: {
    mode: GameRestrictionMode;
    corridor: GameLevelCorridor | null;
    revision: number;
    at: number;
  };

  constructor(private readonly repository: GameRestrictionsRepository) {}

  onModuleInit(): void {
    // Do not stop the whole CUP process on a bad bootstrap value: the existing
    // GAME guard used to answer 503 per request. Keep that boundary, log loudly
    // and let the guard/admin endpoint fail closed when the value is requested.
    let environmentMode = 'INVALID';
    try {
      environmentMode = readGameEnvironmentMode();
    } catch {
      this.logger.error('GAME_LEVEL_MODE_INVALID: expected off, shadow or enforce');
    }
    this.logger.log(
      'Game restrictions admin=' +
        readGameRestrictionsAdminEnabled() +
        ' environmentMode=' +
        environmentMode
    );
  }

  async overview(): Promise<GameRestrictionsOverview> {
    const settings = await this.call(() => this.repository.getSettings());
    if (settings) {
      this.validateStoredSettings(settings);
      this.rememberSettings(settings);
    } else {
      this.modeCache = undefined;
    }
    const environmentMode = this.optionalEnvironmentMode(settings !== null);
    const mode = settings?.mode ?? environmentMode!;
    return {
      ...this.settingsView(settings, mode, settings ? 'SETTINGS' : 'ENVIRONMENT'),
      scale: {
        min: GAME_LEVEL_MIN,
        max: GAME_LEVEL_MAX,
        grades: GAME_LEVEL_GRADE_BANDS.map((band) => band.grade),
        precision: GAME_LEVEL_PRECISION
      },
      flags: {
        adminEnabled: readGameRestrictionsAdminEnabled(),
        environmentMode: environmentMode ?? mode,
        environmentModeValid: environmentMode !== null
      }
    };
  }

  /**
   * The persisted CUP setting is the authoritative GAME mode once it exists.
   * The environment variable remains the bootstrap/default for installations
   * that never opened the CUP page, exactly like the existing GAME guard.
   */
  async resolveGuardMode(): Promise<GameGuardModeResolution> {
    const resolved = await this.resolveGuardSettings();
    return { mode: resolved.mode, source: resolved.source };
  }

  /**
   * LEVEL-D04: mode and corridor come from one read of one document, so a writer can
   * never pair a new mode with a stale corridor (or the reverse). The cached value keeps
   * the same fail-closed behaviour as the mode-only resolution it replaces.
   */
  async resolveGuardSettings(): Promise<GameGuardSettingsResolution> {
    const now = Date.now();
    if (this.modeCache && now - this.modeCache.at < MODE_CACHE_TTL_MS) {
      return {
        mode: this.modeCache.mode,
        corridor: this.modeCache.corridor,
        revision: this.modeCache.revision,
        source: 'SETTINGS_CACHED'
      };
    }
    let settings: GameRestrictionsSettingsDocument | null;
    try {
      settings = await this.call(() => this.repository.getSettings());
    } catch (error) {
      if (this.modeCache) {
        this.logger.warn(
          'Game restrictions settings read failed; using the last persisted GAME mode: ' +
            this.summarizeError(error)
        );
        return {
          mode: this.modeCache.mode,
          corridor: this.modeCache.corridor,
          revision: this.modeCache.revision,
          source: 'SETTINGS_CACHED'
        };
      }
      // Without a successfully read persisted mode we cannot know whether CUP
      // stored ENFORCE. Falling back to the bootstrap environment value would
      // silently turn a configured restriction into ALLOW/GUARD_DISABLED.
      this.logger.error(
        'Game restrictions settings read failed with no cached mode; failing closed: ' +
          this.summarizeError(error)
      );
      throw new ServiceUnavailableException({
        code: 'GAME_RESTRICTIONS_MODE_UNAVAILABLE',
        message: 'Game restrictions mode is temporarily unavailable'
      });
    }
    if (!settings) {
      this.modeCache = undefined;
      // No stored CUP setting yet: the bootstrap environment mode applies and there is
      // no network corridor. LEVEL-D04 forbids inventing one locally.
      return { mode: this.environmentMode(), corridor: null, revision: 0, source: 'ENVIRONMENT' };
    }
    this.validateStoredSettings(settings);
    this.rememberSettings(settings);
    return {
      mode: settings.mode,
      corridor: settings.corridor ?? null,
      revision: settings.revision,
      source: 'SETTINGS'
    };
  }

  async save(
    dto: UpdateGameRestrictionsDto,
    user?: RequestUser
  ): Promise<GameRestrictionsMutationResult> {
    const mode = this.requireMode(dto.mode);
    const corridor = this.requireCorridor(dto.corridor);
    // LEVEL-D04: ENFORCE without a corridor would advertise an enforced restriction and
    // silently admit everyone. The single switch and the network corridor are saved
    // together, so the pair can never contradict itself.
    if (mode === 'ENFORCE' && corridor === null) {
      throw new BadRequestException({
        code: 'GAME_CORRIDOR_REQUIRED_FOR_ENFORCE',
        message: 'ENFORCE requires the network corridor lowerOffset and upperOffset'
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
      return this.replayMutation(replayed, mode, corridor, reason);
    }

    const current = await this.call(() => this.repository.getSettings());
    if (current) {
      this.validateStoredSettings(current);
      this.rememberSettings(current);
    } else {
      this.modeCache = undefined;
    }
    const currentRevision = current?.revision ?? 0;
    if (currentRevision !== expectedRevision) {
      throw this.revisionConflict(currentRevision);
    }
    if (current && current.mode === mode && sameCorridor(current.corridor, corridor)) {
      return {
        changed: false,
        replayed: false,
        revision: currentRevision,
        settings: this.settingsView(current, current.mode, 'SETTINGS'),
        event: null
      };
    }

    const now = new Date().toISOString();
    const event: GameRestrictionsEventDocument = {
      id: 'game_restrictions_evt:' + randomUUID(),
      schemaVersion: GAME_RESTRICTIONS_SCHEMA_VERSION,
      action: 'UPDATE',
      before: current ? { mode: current.mode, corridor: current.corridor ?? null } : null,
      after: { mode, corridor },
      revisionBefore: currentRevision,
      revisionAfter: currentRevision + 1,
      occurredAt: now,
      actor,
      reason,
      idempotencyKey
    };
    const nextSettings: GameRestrictionsSettingsDocument = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: GAME_RESTRICTIONS_SCHEMA_VERSION,
      mode,
      corridor,
      revision: event.revisionAfter,
      updatedAt: now,
      updatedBy: actor,
      lastEventId: event.id
    };
    const applied = await this.call(() =>
      this.repository.applyChange({ event, nextSettings, expectedRevision })
    );
    if (applied === 'duplicate') {
      return this.replayDuplicate(idempotencyKey, mode, corridor, reason);
    }
    if (applied !== 'ok') {
      const latest = await this.call(() => this.repository.getSettings());
      throw this.revisionConflict(latest?.revision ?? 0);
    }
    this.rememberSettings(nextSettings);
    return {
      changed: true,
      replayed: false,
      revision: event.revisionAfter,
      settings: this.settingsView(nextSettings, mode, 'SETTINGS'),
      event: this.toEventView(event)
    };
  }

  async listEvents(input: {
    before?: string;
    limit?: number;
  }): Promise<GameRestrictionsEventsResult> {
    const limit = this.clampLimit(input.limit);
    const cursor = this.parseEventCursor(input.before);
    const rows = await this.call(() =>
      this.repository.listEvents({ before: cursor, limit: limit + 1 })
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((event) => this.toEventView(event)),
      nextBefore: rows.length > limit && last ? last.occurredAt + '|' + last.id : null
    };
  }

  async rules(organizerLevel?: unknown): Promise<GameRestrictionsRulesResult> {
    const settings = await this.call(() => this.repository.getSettings());
    if (settings) {
      this.validateStoredSettings(settings);
      this.rememberSettings(settings);
    } else {
      this.modeCache = undefined;
    }
    const environmentMode = this.optionalEnvironmentMode(settings !== null);
    const mode = settings?.mode ?? environmentMode!;
    const corridor = settings?.corridor ?? null;
    let effectiveRange: GameCorridorRange | null = null;
    if (organizerLevel !== undefined && organizerLevel !== null && organizerLevel !== '') {
      const numeric = Number(organizerLevel);
      if (!Number.isFinite(numeric) || numeric < GAME_LEVEL_MIN || numeric > GAME_LEVEL_MAX) {
        throw new BadRequestException({
          code: 'INVALID_ORGANIZER_LEVEL',
          message: 'organizerLevel must be a canonical numeric level between 1 and 7'
        });
      }
      effectiveRange = gameCorridorRange(numeric, corridor);
    }
    return {
      schemaVersion: GAME_RESTRICTIONS_SCHEMA_VERSION,
      tenantId: this.tenantId,
      revision: settings?.revision ?? 0,
      mode,
      modeSource: settings ? 'SETTINGS' : 'ENVIRONMENT',
      enforced: mode === 'ENFORCE',
      shadow: mode === 'SHADOW',
      // LEVEL-D04: a configured corridor participates in every decision unless the guard
      // is OFF; it vetoes only under ENFORCE and is observed under SHADOW.
      corridorApplied: corridor !== null && mode !== 'OFF',
      corridorEnforced: corridor !== null && mode === 'ENFORCE',
      corridor,
      updatedAt: settings?.updatedAt ?? null,
      effectiveRange,
      networkScope: 'ALL_STATIONS'
    };
  }

  async assertIntegrationToken(provided: string | undefined): Promise<void> {
    if (this.integrationToken.length < INTEGRATION_TOKEN_MIN_LENGTH) {
      throw new ServiceUnavailableException({
        code: 'GAME_RESTRICTIONS_TOKEN_NOT_CONFIGURED',
        message: 'Game restrictions integration token is not configured'
      });
    }
    const candidate = String(provided ?? '').trim();
    if (!candidate) {
      throw new UnauthorizedException({
        code: 'GAME_RESTRICTIONS_UNAUTHORIZED',
        message: 'Game restrictions integration token is required'
      });
    }
    const expectedDigest = createHash('sha256').update(this.integrationToken).digest();
    const candidateDigest = createHash('sha256').update(candidate).digest();
    if (!timingSafeEqual(expectedDigest, candidateDigest)) {
      throw new UnauthorizedException({
        code: 'GAME_RESTRICTIONS_UNAUTHORIZED',
        message: 'Game restrictions integration token is invalid'
      });
    }
  }

  private settingsView(
    settings: GameRestrictionsSettingsDocument | null,
    mode: GameRestrictionMode,
    modeSource: 'SETTINGS' | 'ENVIRONMENT'
  ): GameRestrictionsSettingsView {
    return {
      schemaVersion: GAME_RESTRICTIONS_SCHEMA_VERSION,
      tenantId: this.tenantId,
      revision: settings?.revision ?? 0,
      mode,
      modeSource,
      corridor: settings?.corridor ?? null,
      updatedAt: settings?.updatedAt ?? null,
      updatedBy: settings?.updatedBy ?? null
    };
  }

  private replayDuplicate(
    idempotencyKey: string,
    mode: GameRestrictionMode,
    corridor: GameLevelCorridor | null,
    reason: string
  ): Promise<GameRestrictionsMutationResult> {
    return this.call(async () => {
      const existing = await this.repository.eventByIdempotencyKey(idempotencyKey);
      if (!existing) {
        throw new ServiceUnavailableException({
          code: 'GAME_RESTRICTIONS_WRITE_RACE',
          message: 'Concurrent game restrictions write has no readable event yet'
        });
      }
      return this.replayMutation(existing, mode, corridor, reason);
    });
  }

  private async replayMutation(
    event: GameRestrictionsEventDocument,
    mode: GameRestrictionMode,
    corridor: GameLevelCorridor | null,
    reason: string
  ): Promise<GameRestrictionsMutationResult> {
    if (
      event.action !== 'UPDATE' ||
      event.after.mode !== mode ||
      !sameCorridor(event.after.corridor, corridor) ||
      event.reason !== reason
    ) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency key belongs to a different game restrictions change'
      });
    }
    // Replay is about the command, not about stale state: another admin may have
    // changed the settings after this event. Return the current settings and
    // current revision so a client does not reuse an outdated expectedRevision.
    const current = await this.call(() => this.repository.getSettings());
    if (current) {
      this.validateStoredSettings(current);
      this.rememberSettings(current);
    } else {
      this.modeCache = undefined;
    }
    return {
      changed: false,
      replayed: true,
      revision: current?.revision ?? event.revisionAfter,
      settings: current
        ? this.settingsView(current, current.mode, 'SETTINGS')
        : {
            schemaVersion: GAME_RESTRICTIONS_SCHEMA_VERSION,
            tenantId: this.tenantId,
            revision: event.revisionAfter,
            mode: event.after.mode,
            modeSource: 'SETTINGS',
            corridor: event.after.corridor,
            updatedAt: event.occurredAt,
            updatedBy: event.actor
          },
      event: this.toEventView(event)
    };
  }

  private toEventView(event: GameRestrictionsEventDocument): GameRestrictionsEventView {
    return {
      id: event.id,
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

  private actorFromUser(user?: RequestUser): GameRestrictionsActor {
    return {
      id: String(user?.id ?? 'unknown').trim() || 'unknown',
      ...(user?.login ? { login: user.login } : {}),
      ...(user?.title ? { title: user.title } : {}),
      ...(user?.roles?.length ? { roles: [...user.roles] } : {})
    };
  }

  private requireMode(value: unknown): GameRestrictionMode {
    if (!isGameRestrictionMode(value)) {
      throw new BadRequestException({
        code: 'INVALID_GAME_RESTRICTION_MODE',
        message: 'mode must be one of ' + GAME_RESTRICTION_MODES.join(', ')
      });
    }
    return value;
  }

  private requireCorridor(value: unknown): GameLevelCorridor | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object') {
      throw new BadRequestException({
        code: 'INVALID_GAME_CORRIDOR',
        message: 'corridor must contain lowerOffset and upperOffset'
      });
    }
    const source = value as { lowerOffset?: unknown; upperOffset?: unknown };
    const lowerOffset = normalizeCorridorOffset(source.lowerOffset);
    const upperOffset = normalizeCorridorOffset(source.upperOffset);
    if (lowerOffset === null || upperOffset === null) {
      throw new BadRequestException({
        code: 'INVALID_GAME_CORRIDOR',
        message: 'lowerOffset and upperOffset must be between 0 and 6'
      });
    }
    return { lowerOffset, upperOffset };
  }

  private requireReason(value: unknown): string {
    const reason = String(value ?? '').trim();
    if (reason.length < GAME_RESTRICTIONS_REASON_MIN_LENGTH) {
      throw new BadRequestException({
        code: 'REASON_REQUIRED',
        message: 'reason must contain at least ' + GAME_RESTRICTIONS_REASON_MIN_LENGTH + ' characters'
      });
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
      throw new BadRequestException({
        code: 'INVALID_REVISION',
        message: 'expectedRevision must be a non-negative integer'
      });
    }
    return revision;
  }

  private revisionConflict(currentRevision: number): ConflictException {
    return new ConflictException({
      code: 'GAME_RESTRICTIONS_REVISION_CONFLICT',
      message: 'Game restrictions changed since they were loaded',
      currentRevision
    });
  }

  private validateStoredSettings(settings: GameRestrictionsSettingsDocument): void {
    if (!isGameRestrictionMode(settings.mode)) {
      throw this.invalidStoredSettings();
    }
    if (!Number.isSafeInteger(settings.revision) || settings.revision < 0) {
      throw this.invalidStoredSettings();
    }
    if (settings.corridor !== null && settings.corridor !== undefined) {
      if (typeof settings.corridor !== 'object') {
        throw this.invalidStoredSettings();
      }
      const lowerOffset = normalizeCorridorOffset(settings.corridor.lowerOffset);
      const upperOffset = normalizeCorridorOffset(settings.corridor.upperOffset);
      if (
        lowerOffset === null ||
        upperOffset === null ||
        settings.corridor.lowerOffset !== lowerOffset ||
        settings.corridor.upperOffset !== upperOffset
      ) {
        throw this.invalidStoredSettings();
      }
    }
  }

  private rememberSettings(settings: GameRestrictionsSettingsDocument): void {
    this.modeCache = {
      mode: settings.mode,
      corridor: settings.corridor ?? null,
      revision: settings.revision,
      at: Date.now()
    };
  }

  private invalidStoredSettings(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: 'GAME_RESTRICTIONS_SETTINGS_INVALID',
      message: 'Stored game restrictions settings are not valid'
    });
  }

  private environmentMode(): GameRestrictionMode {
    try {
      return readGameEnvironmentMode();
    } catch {
      throw new ServiceUnavailableException({
        code: 'GAME_LEVEL_MODE_INVALID',
        message: 'GAME_LEVEL_GUARD_MODE must be off, shadow or enforce'
      });
    }
  }

  private optionalEnvironmentMode(
    hasStoredSettings: boolean
  ): GameRestrictionMode | null {
    if (hasStoredSettings) {
      try {
        return readGameEnvironmentMode();
      } catch {
        // A stored CUP setting is authoritative; a broken bootstrap value must
        // not take down the cabinet read API or the admin overview.
        return null;
      }
    }
    return this.environmentMode();
  }

  private parseEventCursor(value: unknown): { at: string; id?: string } | undefined {
    const raw = String(value ?? '').trim();
    if (!raw) return undefined;
    const separator = raw.indexOf('|');
    const at = separator >= 0 ? raw.slice(0, separator) : raw;
    const id = separator >= 0 ? raw.slice(separator + 1).trim() : '';
    if (!at || Number.isNaN(Date.parse(at))) {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'before must be an ISO timestamp cursor'
      });
    }
    return id ? { at, id } : { at };
  }

  private clampLimit(value: unknown): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return GAME_RESTRICTIONS_DEFAULT_LIMIT;
    return Math.min(GAME_RESTRICTIONS_MAX_LIMIT, Math.trunc(parsed));
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      await this.repository.connect();
      return await fn();
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (isMongoIndexReadinessError(error)) {
        throw new ServiceUnavailableException({
          code: 'GAME_RESTRICTIONS_INDEX_NOT_READY',
          message: 'Game restrictions indexes are not ready for production'
        });
      }
      if (
        String((error as Error)?.message ?? '').includes('Transaction numbers are only allowed') ||
        String((error as Error)?.message ?? '').includes('replica set')
      ) {
        throw new ServiceUnavailableException({
          code: 'GAME_RESTRICTIONS_TRANSACTION_REQUIRED',
          message: 'Game restrictions changes require MongoDB transactions'
        });
      }
      this.logger.error('Game restrictions storage failed: ' + this.summarizeError(error));
      throw new ServiceUnavailableException({
        code: 'GAME_RESTRICTIONS_STORE_UNAVAILABLE',
        message: 'Game restrictions storage is unavailable'
      });
    }
  }

  private summarizeError(error: unknown): string {
    if (error instanceof Error) return error.name;
    return typeof error;
  }
}
