import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Collection, Db, Document, MongoClient } from 'mongodb';
import {
  ensureMongoIndex,
  isMongoIndexReadinessError,
  isProductionRuntime
} from '../../common/mongo-index.guard';
import { Tournament, TournamentStatus } from '../../tournaments/tournaments.types';
import { VivaAdminService } from './viva-admin.service';
import { VivaTournamentsService } from './viva-tournaments.service';

export const VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS = 31;
const MAX_OMITTED_EXERCISE_LOOKUPS = 8;
const OMITTED_EXERCISE_LOOKUP_CONCURRENCY = 2;

export interface VivaTournamentSnapshotListOptions {
  date?: string;
  from?: string;
  to?: string;
  refreshOnRead?: boolean;
}

export interface VivaTournamentSnapshot {
  key: string;
  generatedAt: string;
  lastSuccessfulAt: string;
  windowFrom: string;
  windowTo: string;
  tournaments: Tournament[];
  tournamentsCount: number;
  refreshReason: string;
  dateLastSuccessfulAt?: Record<string, string>;
}

export interface VivaTournamentSnapshotDiagnostics {
  enabled: boolean;
  refreshEnabled: boolean;
  publicDateRevalidationEnabled: boolean;
  readModelEnabled: boolean;
  mongoEnabled: boolean;
  inProgress: boolean;
  activeMode: boolean;
  activeRefreshIntervalMs: number;
  idleRefreshIntervalMs: number;
  activeWindowMs: number;
  hydrateRetryMs: number;
  windowPastDays: number;
  windowLookaheadDays: number;
  lastPublicReadAt?: string;
  lastHydrateFailureAt?: string;
  lastStartedAt?: string;
  lastSuccessfulAt?: string;
  lastFailureAt?: string;
  lastError?: string;
  nextRefreshAt?: string;
  snapshot?: {
    generatedAt: string;
    windowFrom: string;
    windowTo: string;
    tournamentsCount: number;
  };
}

export interface VivaTournamentSnapshotFreshness {
  refreshEnabled: boolean;
  readModelEnabled: boolean;
  refreshInProgress: boolean;
  stale: boolean;
  snapshotAvailable: boolean;
  snapshotAgeMs?: number;
  lastSuccessfulAt?: string;
}

export interface VivaTournamentSnapshotRefreshResult {
  enabled: boolean;
  refreshed: boolean;
  reason: 'disabled' | 'fresh' | 'refreshed' | 'refresh_failed';
  snapshotAvailable: boolean;
  snapshotAgeMs?: number;
  lastSuccessfulAt?: string;
}

export interface VivaTournamentSnapshotDayRefreshResult {
  enabled: boolean;
  refreshed: boolean;
  reason: 'refreshed' | 'cooldown' | 'refresh_failed';
  date: string;
  snapshotAvailable: boolean;
  tournaments: Tournament[];
  removedExerciseIds?: string[];
  refreshedAt?: string;
  retryAfterMs?: number;
  persisted?: boolean;
}

export interface VivaTournamentSnapshotRangeRefreshResult {
  enabled: boolean;
  refreshed: boolean;
  reason: 'refreshed' | 'partial' | 'cooldown' | 'refresh_failed';
  from: string;
  to: string;
  requestedDays: number;
  refreshedDays: number;
  failedDays: number;
  refreshedDates: string[];
  failedDates: string[];
  tournamentsCount: number;
  snapshotAvailable: boolean;
  refreshedAt?: string;
  retryAfterMs?: number;
  persisted?: boolean;
}

export interface VivaTournamentSnapshotDayRevalidationResult {
  enabled: boolean;
  scheduled: boolean;
  refreshed: boolean;
  reason: 'disabled' | 'fresh' | 'refreshed' | 'refresh_failed' | 'cooldown' | 'out_of_range';
  date: string;
  snapshotAvailable: boolean;
  snapshotAgeMs?: number;
  lastSuccessfulAt?: string;
  retryAfterMs?: number;
}

type VivaTournamentSnapshotDocument = Document & VivaTournamentSnapshot;

@Injectable()
export class VivaTournamentSnapshotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VivaTournamentSnapshotService.name);
  private readonly snapshotKey = 'default';
  private readonly readModelEnabled = this.readBooleanEnv('VIVA_TOURNAMENT_SNAPSHOT_READ_MODEL', false);
  private readonly refreshEnabled = this.readBooleanEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_ENABLED',
    this.readModelEnabled
  );
  private readonly publicDateRevalidationEnabled = this.readBooleanEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_PUBLIC_REVALIDATION_ENABLED',
    this.refreshEnabled || this.readModelEnabled
  );
  private readonly activeRefreshIntervalMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_ACTIVE_REFRESH_MS',
    60_000
  );
  private readonly idleRefreshIntervalMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_IDLE_REFRESH_MS',
    300_000
  );
  private readonly activeWindowMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_ACTIVE_WINDOW_MS',
    this.activeRefreshIntervalMs * 2
  );
  private readonly hydrateRetryMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_HYDRATE_RETRY_MS',
    60_000
  );
  private readonly manualRefreshCooldownMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_MANUAL_REFRESH_COOLDOWN_MS',
    15_000
  );
  private readonly tickMs = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_TICK_MS',
    Math.min(30_000, this.activeRefreshIntervalMs)
  );
  private readonly windowPastDays = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_PAST_DAYS',
    7
  );
  private readonly windowLookaheadDays = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_SNAPSHOT_LOOKAHEAD_DAYS',
    45
  );
  private readonly mongoUri = this.normalizeString(
    process.env.VIVA_TOURNAMENT_SNAPSHOT_MONGODB_URI
      ?? process.env.TOURNAMENTS_MONGODB_URI
      ?? process.env.MONGODB_URI
  );
  private readonly mongoDbName =
    this.normalizeString(
      process.env.VIVA_TOURNAMENT_SNAPSHOT_MONGODB_DB
        ?? process.env.TOURNAMENTS_MONGODB_DB
    ) ?? 'games';
  private readonly collectionName =
    this.normalizeString(process.env.VIVA_TOURNAMENT_SNAPSHOT_COLLECTION)
    ?? 'viva_tournament_snapshots';

  private client?: MongoClient;
  private db?: Db;
  private refreshTimer?: NodeJS.Timeout;
  private snapshot?: VivaTournamentSnapshot;
  private refreshPromise?: Promise<VivaTournamentSnapshot | null>;
  private manualRefreshPromise?: Promise<VivaTournamentSnapshotDayRefreshResult>;
  private manualRefreshDate?: string;
  private manualRangeRefreshPromise?: Promise<VivaTournamentSnapshotRangeRefreshResult>;
  private manualRangeRefreshKey?: string;
  private hydrateAttempted = false;
  private lastHydrateFailureAt?: number;
  private indexesEnsured = false;
  private lastPublicReadAt?: number;
  private lastStartedAt?: string;
  private lastFailureAt?: string;
  private lastError?: string;
  private lastManualRefreshAt?: number;
  private lastManualRefreshAttemptAt?: number;
  private lastPublicDateRefreshAttemptAt?: number;

  constructor(
    private readonly vivaTournamentsService: VivaTournamentsService,
    @Optional() private readonly vivaAdminService?: VivaAdminService
  ) {
    if (this.refreshEnabled) {
      this.refreshTimer = setInterval(() => {
        this.scheduleRefreshIfDue('interval');
      }, this.tickMs);
      this.refreshTimer.unref?.();
    }
  }

  async onModuleInit(): Promise<void> {
    if (
      (!this.refreshEnabled && !this.readModelEnabled && !this.publicDateRevalidationEnabled)
      || !this.mongoUri
      || !isProductionRuntime()
    ) {
      return;
    }
    try {
      await this.collection();
    } catch (error) {
      await this.onModuleDestroy();
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    if (this.client) {
      await this.client.close().catch(() => undefined);
      this.client = undefined;
      this.db = undefined;
    }
  }

  isEnabled(): boolean {
    return this.refreshEnabled;
  }

  /** Persisted observation only. No memory fallback, source refresh, audit or index creation. */
  async readOwnerPreparationSnapshot(): Promise<{
    document: Record<string, unknown>;
    freshnessIntervalMs: number;
  } | null> {
    if (!this.readModelEnabled || !this.mongoUri) return null;
    const collection = await this.collection(false);
    const rows = await collection.find({ key: this.snapshotKey }, {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000,
      projection: {
        _id: 0, key: 1, generatedAt: 1, lastSuccessfulAt: 1,
        windowFrom: 1, windowTo: 1, dateLastSuccessfulAt: 1, tournamentsCount: 1,
        'tournaments.id': 1, 'tournaments.exerciseId': 1, 'tournaments.name': 1,
        'tournaments.source': 1, 'tournaments.startsAt': 1, 'tournaments.endsAt': 1,
        'tournaments.updatedAt': 1, 'tournaments.isPublic': 1, 'tournaments.status': 1,
        'tournaments.rawStatus': 1, 'tournaments.maxPlayers': 1,
        'tournaments.participantsCount': 1, 'tournaments.accessLevels': 1,
        'tournaments.gender': 1, 'tournaments.exerciseTypeId': 1,
        'tournaments.tournamentType': 1
      }
    }).limit(2).toArray();
    if (rows.length !== 1) return null;
    return { document: rows[0]!, freshnessIntervalMs: this.activeRefreshIntervalMs };
  }

  // A single majority read for the background Home projection, including the actual
  // per-date freshness. Never initiate a provider refresh, even on an empty replica.
  async readHomeSnapshot() {
    if (!this.readModelEnabled || !this.mongoUri) return undefined;
    const collection = await this.collection(false);
    const document = await collection.findOne({ key: this.snapshotKey }, {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000,
      projection: {
        generatedAt: 1, lastSuccessfulAt: 1, windowFrom: 1, windowTo: 1, dateLastSuccessfulAt: 1,
        tournamentsCount: 1, 'tournaments.id': 1, 'tournaments.name': 1, 'tournaments.source': 1,
        'tournaments.isPublic': 1, 'tournaments.status': 1, 'tournaments.rawStatus': 1,
        'tournaments.startsAt': 1, 'tournaments.endsAt': 1, 'tournaments.studioId': 1,
        'tournaments.studioName': 1, 'tournaments.trainerName': 1, 'tournaments.locationName': 1,
        'tournaments.tournamentType': 1, 'tournaments.maxPlayers': 1, 'tournaments.participantsCount': 1,
        'tournaments.waitlistCount': 1, 'tournaments.exerciseId': 1
      }
    });
    const snapshot = this.toSnapshot(document);
    if (!snapshot || snapshot.tournamentsCount !== document?.tournamentsCount)
      throw Error('TOURNAMENT_HOME_SNAPSHOT_INCOMPLETE');
    return snapshot;
  }

  async listTournaments(options?: VivaTournamentSnapshotListOptions): Promise<Tournament[] | null> {
    if (!this.refreshEnabled && !this.readModelEnabled) {
      return null;
    }

    const snapshot = await this.getCurrentSnapshot();
    if (options?.refreshOnRead !== false) {
      this.lastPublicReadAt = Date.now();
      if (this.refreshEnabled) {
        this.scheduleRefreshIfDue(snapshot ? 'read' : 'cold_read');
      }
    }
    if (!this.readModelEnabled || !snapshot || !this.coversOptions(snapshot, options)) {
      return null;
    }

    return this.filterTournaments(snapshot.tournaments, options);
  }

  async refreshNow(reason = 'manual'): Promise<VivaTournamentSnapshot | null> {
    return this.refreshSnapshotNow(reason);
  }

  async revalidateDateIfStale(
    date: string,
    reason = 'public_list_revalidation'
  ): Promise<VivaTournamentSnapshotDayRevalidationResult> {
    const normalizedDate = this.normalizeDateKey(date);
    if (!normalizedDate) {
      throw new Error('Public Viva tournament revalidation requires date in YYYY-MM-DD format');
    }

    if (!this.publicDateRevalidationEnabled) {
      return this.buildDayRevalidationResult('disabled', normalizedDate, false, false);
    }

    const today = this.toMoscowDateKey(new Date());
    const windowFrom = this.addDays(today, -this.windowPastDays);
    const windowTo = this.addDays(today, this.windowLookaheadDays);
    if (normalizedDate < windowFrom || normalizedDate > windowTo) {
      return this.buildDayRevalidationResult('out_of_range', normalizedDate, false, false);
    }

    const snapshot = await this.getCurrentSnapshot();
    const snapshotAgeMs = this.resolveSnapshotAgeMs(snapshot, Date.now(), normalizedDate);
    if (
      snapshot
      && this.coversOptions(snapshot, { date: normalizedDate })
      && snapshotAgeMs !== undefined
      && snapshotAgeMs < this.activeRefreshIntervalMs
    ) {
      return this.buildDayRevalidationResult('fresh', normalizedDate, false, false, snapshot);
    }

    if (this.manualRefreshPromise) {
      const activeRefresh = this.manualRefreshPromise;
      if (this.manualRefreshDate === normalizedDate) {
        const activeResult = await activeRefresh;
        return this.buildDayRevalidationFromRefresh(activeResult);
      }
      return this.buildDayRevalidationResult(
        'cooldown',
        normalizedDate,
        false,
        false,
        snapshot,
        this.activeRefreshIntervalMs
      );
    }
    if (this.refreshPromise) {
      return this.buildDayRevalidationResult(
        'cooldown',
        normalizedDate,
        false,
        false,
        snapshot,
        this.activeRefreshIntervalMs
      );
    }

    const now = Date.now();
    const retryAfterMs = this.lastPublicDateRefreshAttemptAt
      ? Math.max(0, this.activeRefreshIntervalMs - (now - this.lastPublicDateRefreshAttemptAt))
      : 0;
    if (retryAfterMs > 0) {
      return this.buildDayRevalidationResult(
        'cooldown',
        normalizedDate,
        false,
        false,
        snapshot,
        retryAfterMs
      );
    }

    this.lastPublicDateRefreshAttemptAt = now;
    const result = await this.startDateRefresh(normalizedDate, reason);
    return this.buildDayRevalidationFromRefresh(result);
  }

  async refreshOnAdminOpen(
    reason = 'admin_open',
    maxAgeMs = 5 * 60_000
  ): Promise<VivaTournamentSnapshotRefreshResult> {
    if (!this.refreshEnabled && !this.readModelEnabled) {
      return {
        enabled: false,
        refreshed: false,
        reason: 'disabled',
        snapshotAvailable: false
      };
    }

    const snapshot = await this.getCurrentSnapshot();
    const snapshotAgeMs = this.resolveSnapshotAgeMs(snapshot);
    if (snapshot && snapshotAgeMs !== undefined && snapshotAgeMs < maxAgeMs) {
      return this.buildRefreshResult('fresh', snapshot, false, snapshotAgeMs);
    }

    const refreshedSnapshot = await this.refreshSnapshotNow(reason, { force: true });
    if (!refreshedSnapshot) {
      return this.buildRefreshResult('refresh_failed', snapshot, false, snapshotAgeMs);
    }

    return this.buildRefreshResult('refreshed', refreshedSnapshot, true);
  }

  async refreshDate(
    date: string,
    reason = 'manual_day_refresh'
  ): Promise<VivaTournamentSnapshotDayRefreshResult> {
    const normalizedDate = this.normalizeDateKey(date);
    if (!normalizedDate) {
      throw new Error('Manual Viva tournament refresh requires date in YYYY-MM-DD format');
    }

    if (this.manualRangeRefreshPromise) {
      return this.buildManualRefreshCooldownResult(normalizedDate);
    }

    if (this.manualRefreshPromise) {
      const activeDate = this.manualRefreshDate;
      const activeResult = await this.manualRefreshPromise;
      if (activeDate === normalizedDate) {
        return activeResult;
      }
      return this.buildManualRefreshCooldownResult(normalizedDate);
    }

    if (this.refreshPromise) {
      await this.refreshPromise;
      if (this.manualRangeRefreshPromise) {
        return this.buildManualRefreshCooldownResult(normalizedDate);
      }
      if (this.manualRefreshPromise) {
        const activeDate = this.manualRefreshDate;
        const activeResult = await this.manualRefreshPromise;
        if (activeDate === normalizedDate) {
          return activeResult;
        }
        return this.buildManualRefreshCooldownResult(normalizedDate);
      }
    }

    const now = Date.now();
    const retryAfterMs = this.lastManualRefreshAttemptAt
      ? Math.max(0, this.manualRefreshCooldownMs - (now - this.lastManualRefreshAttemptAt))
      : 0;
    if (retryAfterMs > 0) {
      return this.buildManualRefreshCooldownResult(normalizedDate, retryAfterMs);
    }

    return this.startDateRefresh(normalizedDate, reason);
  }

  async refreshRange(
    from: string,
    to: string,
    reason = 'manual_range_refresh'
  ): Promise<VivaTournamentSnapshotRangeRefreshResult> {
    const dates = this.requireManualRefreshRange(from, to);
    const normalizedFrom = dates[0];
    const normalizedTo = dates[dates.length - 1];
    const rangeKey = `${normalizedFrom}:${normalizedTo}`;

    if (this.manualRangeRefreshPromise) {
      if (this.manualRangeRefreshKey === rangeKey) {
        return this.manualRangeRefreshPromise;
      }
      return this.buildManualRangeCooldownResult(normalizedFrom, normalizedTo, dates.length);
    }

    if (this.manualRefreshPromise) {
      await this.manualRefreshPromise;
      return this.buildManualRangeCooldownResult(normalizedFrom, normalizedTo, dates.length);
    }

    if (this.refreshPromise) {
      await this.refreshPromise;
      if (this.manualRangeRefreshPromise) {
        if (this.manualRangeRefreshKey === rangeKey) {
          return this.manualRangeRefreshPromise;
        }
        return this.buildManualRangeCooldownResult(normalizedFrom, normalizedTo, dates.length);
      }
      if (this.manualRefreshPromise) {
        await this.manualRefreshPromise;
        return this.buildManualRangeCooldownResult(normalizedFrom, normalizedTo, dates.length);
      }
    }

    const now = Date.now();
    const retryAfterMs = this.lastManualRefreshAttemptAt
      ? Math.max(0, this.manualRefreshCooldownMs - (now - this.lastManualRefreshAttemptAt))
      : 0;
    if (retryAfterMs > 0) {
      return this.buildManualRangeCooldownResult(
        normalizedFrom,
        normalizedTo,
        dates.length,
        retryAfterMs
      );
    }

    return this.startRangeRefresh(dates, reason);
  }

  private startDateRefresh(
    normalizedDate: string,
    reason: string
  ): Promise<VivaTournamentSnapshotDayRefreshResult> {
    this.lastManualRefreshAttemptAt = Date.now();
    this.manualRefreshDate = normalizedDate;
    const operation = this.refreshSnapshotDate(normalizedDate, reason);
    const snapshotPromise = operation.then((result) => result.snapshot);
    const trackedSnapshotPromise = snapshotPromise.finally(() => {
      if (this.refreshPromise === trackedSnapshotPromise) {
        this.refreshPromise = undefined;
      }
    });
    this.refreshPromise = trackedSnapshotPromise;
    const responsePromise = operation.then((result) => result.response);
    const trackedResponsePromise = responsePromise.finally(() => {
      if (this.manualRefreshPromise === trackedResponsePromise) {
        this.manualRefreshPromise = undefined;
        this.manualRefreshDate = undefined;
      }
    });
    this.manualRefreshPromise = trackedResponsePromise;
    return trackedResponsePromise;
  }

  private startRangeRefresh(
    dates: string[],
    reason: string
  ): Promise<VivaTournamentSnapshotRangeRefreshResult> {
    const from = dates[0];
    const to = dates[dates.length - 1];
    this.lastManualRefreshAttemptAt = Date.now();
    this.manualRangeRefreshKey = `${from}:${to}`;
    const operation = this.refreshSnapshotRange(dates, reason);
    const snapshotPromise = operation.then((result) => result.snapshot);
    const trackedSnapshotPromise = snapshotPromise.finally(() => {
      if (this.refreshPromise === trackedSnapshotPromise) {
        this.refreshPromise = undefined;
      }
    });
    this.refreshPromise = trackedSnapshotPromise;
    const responsePromise = operation.then((result) => result.response);
    const trackedResponsePromise = responsePromise.finally(() => {
      if (this.manualRangeRefreshPromise === trackedResponsePromise) {
        this.manualRangeRefreshPromise = undefined;
        this.manualRangeRefreshKey = undefined;
      }
    });
    this.manualRangeRefreshPromise = trackedResponsePromise;
    return trackedResponsePromise;
  }

  private async buildManualRefreshCooldownResult(
    date: string,
    retryAfterMs = this.lastManualRefreshAttemptAt
      ? Math.max(
          0,
          this.manualRefreshCooldownMs - (Date.now() - this.lastManualRefreshAttemptAt)
        )
      : this.manualRefreshCooldownMs
  ): Promise<VivaTournamentSnapshotDayRefreshResult> {
    const snapshot = await this.getCurrentSnapshot();
    return {
      enabled: true,
      refreshed: false,
      reason: 'cooldown',
      date,
      snapshotAvailable: Boolean(snapshot),
      tournaments: snapshot
        ? this.filterTournaments(snapshot.tournaments, { date })
        : [],
      retryAfterMs,
      ...(this.lastManualRefreshAt
        ? { refreshedAt: new Date(this.lastManualRefreshAt).toISOString() }
        : {})
    };
  }

  private async buildManualRangeCooldownResult(
    from: string,
    to: string,
    requestedDays: number,
    retryAfterMs = this.lastManualRefreshAttemptAt
      ? Math.max(
          0,
          this.manualRefreshCooldownMs - (Date.now() - this.lastManualRefreshAttemptAt)
        )
      : this.manualRefreshCooldownMs
  ): Promise<VivaTournamentSnapshotRangeRefreshResult> {
    const snapshot = await this.getCurrentSnapshot();
    return {
      enabled: true,
      refreshed: false,
      reason: 'cooldown',
      from,
      to,
      requestedDays,
      refreshedDays: 0,
      failedDays: 0,
      refreshedDates: [],
      failedDates: [],
      tournamentsCount: 0,
      snapshotAvailable: Boolean(snapshot),
      retryAfterMs,
      ...(this.lastManualRefreshAt
        ? { refreshedAt: new Date(this.lastManualRefreshAt).toISOString() }
        : {})
    };
  }

  private async refreshSnapshotNow(
    reason: string,
    options?: {
      force?: boolean;
    }
  ): Promise<VivaTournamentSnapshot | null> {
    if (!this.refreshEnabled && options?.force !== true) {
      return null;
    }
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.refreshSnapshot(reason).finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  getFreshnessMetadata(date?: string): VivaTournamentSnapshotFreshness {
    const now = Date.now();
    const snapshotAgeMs = this.resolveSnapshotAgeMs(this.snapshot, now, date);
    const lastSuccessfulAt = this.resolveLastSuccessfulAt(this.snapshot, date);
    const refreshIntervalMs = this.normalizeDateKey(date)
      ? this.activeRefreshIntervalMs
      : this.resolveRefreshIntervalMs(now);
    const stale =
      !this.snapshot
      || snapshotAgeMs === undefined
      || snapshotAgeMs > refreshIntervalMs;
    return {
      refreshEnabled: this.refreshEnabled,
      readModelEnabled: this.readModelEnabled,
      refreshInProgress: Boolean(this.refreshPromise),
      stale,
      snapshotAvailable: Boolean(this.snapshot),
      ...(snapshotAgeMs !== undefined ? { snapshotAgeMs } : {}),
      ...(lastSuccessfulAt ? { lastSuccessfulAt } : {})
    };
  }

  getDiagnostics(): VivaTournamentSnapshotDiagnostics {
    const now = Date.now();
    const intervalMs = this.resolveRefreshIntervalMs(now);
    const nextRefreshAt = this.snapshot
      ? Date.parse(this.snapshot.lastSuccessfulAt) + intervalMs
      : undefined;
    return {
      enabled:
        this.refreshEnabled
        || this.readModelEnabled
        || this.publicDateRevalidationEnabled,
      refreshEnabled: this.refreshEnabled,
      publicDateRevalidationEnabled: this.publicDateRevalidationEnabled,
      readModelEnabled: this.readModelEnabled,
      mongoEnabled: Boolean(this.mongoUri),
      inProgress: Boolean(this.refreshPromise),
      activeMode: this.isActiveMode(now),
      activeRefreshIntervalMs: this.activeRefreshIntervalMs,
      idleRefreshIntervalMs: this.idleRefreshIntervalMs,
      activeWindowMs: this.activeWindowMs,
      hydrateRetryMs: this.hydrateRetryMs,
      windowPastDays: this.windowPastDays,
      windowLookaheadDays: this.windowLookaheadDays,
      ...(this.lastPublicReadAt ? { lastPublicReadAt: new Date(this.lastPublicReadAt).toISOString() } : {}),
      ...(this.lastHydrateFailureAt ? { lastHydrateFailureAt: new Date(this.lastHydrateFailureAt).toISOString() } : {}),
      ...(this.lastStartedAt ? { lastStartedAt: this.lastStartedAt } : {}),
      ...(this.snapshot?.lastSuccessfulAt ? { lastSuccessfulAt: this.snapshot.lastSuccessfulAt } : {}),
      ...(this.lastFailureAt ? { lastFailureAt: this.lastFailureAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(nextRefreshAt ? { nextRefreshAt: new Date(nextRefreshAt).toISOString() } : {}),
      ...(this.snapshot
        ? {
            snapshot: {
              generatedAt: this.snapshot.generatedAt,
              windowFrom: this.snapshot.windowFrom,
              windowTo: this.snapshot.windowTo,
              tournamentsCount: this.snapshot.tournamentsCount
            }
          }
        : {})
    };
  }

  private async getCurrentSnapshot(): Promise<VivaTournamentSnapshot | undefined> {
    if (this.snapshot) {
      return this.snapshot;
    }

    const now = Date.now();
    if (
      this.hydrateAttempted
      && (
        !this.lastHydrateFailureAt
        || now - this.lastHydrateFailureAt < this.hydrateRetryMs
      )
    ) {
      return this.snapshot;
    }
    this.hydrateAttempted = true;
    if (!this.mongoUri) {
      return undefined;
    }

    try {
      const document = await this.collection().then((collection) =>
        collection.findOne({ key: this.snapshotKey })
      );
      const snapshot = this.toSnapshot(document);
      if (snapshot) {
        this.snapshot = snapshot;
      }
      this.lastHydrateFailureAt = undefined;
    } catch (error) {
      this.lastHydrateFailureAt = Date.now();
      this.logger.warn(`Failed to hydrate Viva tournament snapshot: ${String(error)}`);
      if (isMongoIndexReadinessError(error)) throw error;
    }
    return this.snapshot;
  }

  private scheduleRefreshIfDue(reason: string): void {
    if (!this.refreshEnabled || this.refreshPromise) {
      return;
    }
    const now = Date.now();
    const lastSuccessfulAt = this.snapshot?.lastSuccessfulAt
      ? Date.parse(this.snapshot.lastSuccessfulAt)
      : 0;
    const intervalMs = this.resolveRefreshIntervalMs(now);
    if (!this.snapshot || !Number.isFinite(lastSuccessfulAt) || now - lastSuccessfulAt >= intervalMs) {
      void this.refreshNow(reason).catch(() => undefined);
    }
  }

  private async refreshSnapshot(reason: string): Promise<VivaTournamentSnapshot | null> {
    const startedAtMs = Date.now();
    this.lastStartedAt = new Date(startedAtMs).toISOString();
    const today = this.toMoscowDateKey(new Date(startedAtMs));
    const windowFrom = this.addDays(today, -this.windowPastDays);
    const windowTo = this.addDays(today, this.windowLookaheadDays);

    try {
      const previousSnapshot = await this.getCurrentSnapshot();
      const tournaments = await this.vivaTournamentsService.listTournaments({
        from: windowFrom,
        to: windowTo
      });
      if (!tournaments) {
        throw new Error('Viva tournaments source returned no data');
      }
      const reconciled = await this.reconcileOmittedTournaments(
        previousSnapshot, tournaments, { from: windowFrom, to: windowTo, lookupDate: today, now: Date.now() }
      );

      const generatedAt = new Date().toISOString();
      const snapshot: VivaTournamentSnapshot = {
        key: this.snapshotKey,
        generatedAt,
        lastSuccessfulAt: generatedAt,
        windowFrom,
        windowTo,
        tournaments: reconciled.tournaments,
        tournamentsCount: reconciled.tournaments.length,
        refreshReason: reason,
        dateLastSuccessfulAt: {}
      };
      this.snapshot = snapshot;
      this.lastError = undefined;
      this.lastFailureAt = undefined;
      await this.persistSnapshot(snapshot);
      return snapshot;
    } catch (error) {
      this.lastFailureAt = new Date().toISOString();
      this.lastError = this.formatError(error);
      this.logger.warn(
        JSON.stringify({
          type: 'viva_tournament_snapshot_refresh_failed',
          reason,
          windowFrom,
          windowTo,
          error: this.lastError
        })
      );
      if (isMongoIndexReadinessError(error)) throw error;
      return this.snapshot ?? null;
    }
  }

  private async refreshSnapshotDate(
    date: string,
    reason: string
  ): Promise<{
    response: VivaTournamentSnapshotDayRefreshResult;
    snapshot: VivaTournamentSnapshot | null;
  }> {
    const startedAt = Date.now();
    this.lastStartedAt = new Date(startedAt).toISOString();
    const previousSnapshot = await this.getCurrentSnapshot();

    try {
      const tournaments = await this.vivaTournamentsService.listTournaments({
        date,
        includePast: true
      });
      if (!tournaments) {
        throw new Error('Viva tournaments source returned no data');
      }
      const reconciled = await this.reconcileOmittedTournaments(
        previousSnapshot, tournaments, { from: date, to: date, lookupDate: date, now: Date.now() }
      );

      const generatedAt = new Date().toISOString();
      const snapshot = this.mergeRefreshedDate(
        previousSnapshot,
        date,
        reconciled.tournaments,
        generatedAt,
        reason
      );
      this.snapshot = snapshot;
      this.lastManualRefreshAt = Date.now();
      this.lastError = undefined;
      this.lastFailureAt = undefined;
      const persisted = await this.persistSnapshot(snapshot);
      return {
        response: {
          enabled: true,
          refreshed: true,
          reason: 'refreshed',
          date,
          snapshotAvailable: true,
          tournaments: this.filterTournaments(snapshot.tournaments, { date }),
          ...(reconciled.removedExerciseIds.length > 0
            ? { removedExerciseIds: reconciled.removedExerciseIds } : {}),
          refreshedAt: generatedAt,
          persisted
        },
        snapshot
      };
    } catch (error) {
      this.lastFailureAt = new Date().toISOString();
      this.lastError = this.formatError(error);
      this.logger.warn(
        JSON.stringify({
          type: 'viva_tournament_snapshot_day_refresh_failed',
          reason,
          date,
          error: this.lastError
        })
      );
      if (isMongoIndexReadinessError(error)) throw error;
      return {
        response: {
          enabled: true,
          refreshed: false,
          reason: 'refresh_failed',
          date,
          snapshotAvailable: Boolean(previousSnapshot),
          tournaments: previousSnapshot
            ? this.filterTournaments(previousSnapshot.tournaments, { date })
            : []
        },
        snapshot: previousSnapshot ?? null
      };
    }
  }

  private async refreshSnapshotRange(
    dates: string[],
    reason: string
  ): Promise<{
    response: VivaTournamentSnapshotRangeRefreshResult;
    snapshot: VivaTournamentSnapshot | null;
  }> {
    const startedAt = Date.now();
    this.lastStartedAt = new Date(startedAt).toISOString();
    const previousSnapshot = await this.getCurrentSnapshot();
    const refreshedAt = new Date().toISOString();
    const refreshedDates: string[] = [];
    const failedDates: string[] = [];
    let tournamentsCount = 0;
    let lookupBudget = MAX_OMITTED_EXERCISE_LOOKUPS;
    let nextSnapshot = previousSnapshot;

    for (const date of dates) {
      try {
        const tournaments = await this.vivaTournamentsService.listTournaments({
          date,
          includePast: true
        });
        if (!tournaments) {
          throw new Error('Viva tournaments source returned no data');
        }
        const reconciled = await this.reconcileOmittedTournaments(
          nextSnapshot, tournaments, { from: date, to: date, lookupDate: date, now: Date.now(), lookupBudget }
        );
        lookupBudget -= reconciled.lookups;
        nextSnapshot = this.mergeRefreshedDate(
          nextSnapshot,
          date,
          reconciled.tournaments,
          refreshedAt,
          reason
        );
        refreshedDates.push(date);
        tournamentsCount += this.filterTournaments(nextSnapshot.tournaments, { date }).length;
      } catch (error) {
        failedDates.push(date);
        this.logger.warn(
          JSON.stringify({
            type: 'viva_tournament_snapshot_range_date_refresh_failed',
            reason,
            date,
            error: this.formatError(error)
          })
        );
        if (isMongoIndexReadinessError(error)) throw error;
      }
    }

    const refreshed = refreshedDates.length > 0;
    const reasonCode = !refreshed
      ? 'refresh_failed'
      : failedDates.length > 0
        ? 'partial'
        : 'refreshed';
    let persisted: boolean | undefined;
    if (refreshed && nextSnapshot) {
      this.snapshot = nextSnapshot;
      this.lastManualRefreshAt = Date.now();
      persisted = await this.persistSnapshot(nextSnapshot);
    }

    if (failedDates.length > 0) {
      this.lastFailureAt = new Date().toISOString();
      this.lastError = `Failed Viva tournament refresh dates: ${failedDates.join(', ')}`;
    } else {
      this.lastFailureAt = undefined;
      this.lastError = undefined;
    }

    return {
      response: {
        enabled: true,
        refreshed,
        reason: reasonCode,
        from: dates[0],
        to: dates[dates.length - 1],
        requestedDays: dates.length,
        refreshedDays: refreshedDates.length,
        failedDays: failedDates.length,
        refreshedDates,
        failedDates,
        tournamentsCount,
        snapshotAvailable: Boolean(nextSnapshot),
        ...(refreshed ? { refreshedAt, persisted } : {})
      },
      snapshot: nextSnapshot ?? null
    };
  }

  private async reconcileOmittedTournaments(
    previous: VivaTournamentSnapshot | undefined,
    fresh: Tournament[],
    scope: { from: string; to: string; lookupDate: string; now: number; lookupBudget?: number }
  ) {
    const { from, to, lookupDate, now, lookupBudget = MAX_OMITTED_EXERCISE_LOOKUPS } = scope;
    const tournaments = new Map(fresh.map(tournament => [tournament.id, tournament]));
    const freshExercises = new Set(fresh.map(tournament => tournament.exerciseId ?? tournament.id));
    const removedExerciseIds: string[] = [];
    const omitted = (previous?.tournaments ?? []).filter(tournament => {
      const date = this.normalizeDateKey(tournament.startsAt);
      return date && date >= from && date <= to && !tournaments.has(tournament.id)
        && !freshExercises.has(tournament.exerciseId ?? tournament.id);
    });
    // Viva's day list omits started exercises. An exact lookup may confirm
    // their current metadata, a cancellation, or a move to a different day.
    omitted.filter(tournament => Date.parse(tournament.startsAt ?? '') <= now)
      .forEach(tournament => tournaments.set(tournament.id, tournament));
    const candidates = omitted
      .filter(tournament => this.normalizeDateKey(tournament.startsAt) === lookupDate)
      .filter(tournament => tournament.status !== TournamentStatus.CANCELED)
      .sort((left, right) => {
        const priority = (item: Tournament) => {
          const start = Date.parse(item.startsAt ?? '');
          const end = Date.parse(item.endsAt ?? '');
          return start <= now && !(end <= now) ? 0 : start > now ? 1 : 2;
        };
        return priority(left) - priority(right);
      })
      .slice(0, lookupBudget);
    const dayOnly = from === to;
    const reachableFrom = dayOnly && previous && previous.windowFrom < from ? previous.windowFrom : from;
    const reachableTo = dayOnly && previous && previous.windowTo > to ? previous.windowTo : to;
    let confirmed = 0;
    for (let index = 0; index < candidates.length; index += OMITTED_EXERCISE_LOOKUP_CONCURRENCY) {
      const batch = candidates.slice(index, index + OMITTED_EXERCISE_LOOKUP_CONCURRENCY);
      const details = await Promise.all(batch.map(tournament =>
        this.vivaAdminService?.getExerciseStatus(
          tournament.exerciseId ?? tournament.id, { scheduleRead: true }
        ).catch(() => null)
      ));
      batch.forEach((tournament, offset) => {
        const detail = details[offset];
        if (!detail) return;
        const startsAt = detail.canceled ? detail.timeFrom ?? tournament.startsAt : detail.timeFrom;
        const start = Date.parse(startsAt ?? '');
        const date = this.normalizeDateKey(startsAt);
        if (!date || !Number.isFinite(start)) return;
        const endsAt = detail.timeTo ?? (startsAt === tournament.startsAt ? tournament.endsAt : undefined);
        const end = Date.parse(endsAt ?? '');
        const finished = end <= now || ['FINISHED', 'COMPLETED', 'DONE', 'CLOSED']
          .includes(detail.rawStatus?.trim().toUpperCase() ?? '');
        const status = detail.canceled ? TournamentStatus.CANCELED
          : finished ? TournamentStatus.FINISHED
          : start <= now ? TournamentStatus.RUNNING
          : TournamentStatus.REGISTRATION;
        confirmed += 1;
        if (date !== lookupDate) removedExerciseIds.push(tournament.exerciseId ?? tournament.id);
        if (date < reachableFrom || date > reachableTo) {
          tournaments.delete(tournament.id);
          return;
        }
        const studioName = detail.studioName ?? tournament.studioName;
        const courtName = detail.courtName ?? tournament.courtName;
        tournaments.set(tournament.id, {
          ...tournament,
          startsAt,
          endsAt,
          status,
          rawStatus: status === TournamentStatus.CANCELED || status === TournamentStatus.FINISHED
            ? status : detail.rawStatus ?? status,
          studioId: detail.studioId ?? tournament.studioId,
          studioName,
          courtName,
          locationName: detail.studioName || detail.courtName
            ? [studioName, courtName].filter(Boolean).join(' · ') : tournament.locationName,
          participantsCount: detail.participantsCount ?? tournament.participantsCount,
          maxPlayers: detail.maxPlayers ?? tournament.maxPlayers
        });
      });
    }
    if (omitted.length > 0) {
      this.logger.debug(JSON.stringify({
        type: 'viva_tournament_snapshot_omissions',
        date: lookupDate,
        omitted: omitted.length,
        lookups: candidates.length,
        confirmed,
        movedOut: removedExerciseIds.length
      }));
    }
    return { tournaments: Array.from(tournaments.values()), removedExerciseIds, lookups: candidates.length };
  }

  private mergeRefreshedDate(
    snapshot: VivaTournamentSnapshot | undefined,
    date: string,
    refreshedTournaments: Tournament[],
    generatedAt: string,
    reason: string
  ): VivaTournamentSnapshot {
    const merged = new Map<string, Tournament>();
    (snapshot?.tournaments ?? [])
      .filter((tournament) => {
        const tournamentDate = this.normalizeDateKey(tournament.startsAt ?? tournament.createdAt);
        return tournamentDate !== date;
      })
      .forEach((tournament) => merged.set(tournament.id, tournament));
    refreshedTournaments.forEach((tournament) => merged.set(tournament.id, tournament));

    const tournaments = Array.from(merged.values()).sort((left, right) => {
      const leftStartsAt = Date.parse(left.startsAt ?? left.createdAt ?? '');
      const rightStartsAt = Date.parse(right.startsAt ?? right.createdAt ?? '');
      const leftRank = Number.isFinite(leftStartsAt) ? leftStartsAt : Number.MAX_SAFE_INTEGER;
      const rightRank = Number.isFinite(rightStartsAt) ? rightStartsAt : Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) {
        return leftRank - rightRank;
      }
      return String(left.name ?? '').localeCompare(String(right.name ?? ''), 'ru');
    });

    return {
      key: this.snapshotKey,
      generatedAt,
      lastSuccessfulAt: snapshot?.lastSuccessfulAt ?? generatedAt,
      windowFrom: snapshot?.windowFrom && snapshot.windowFrom < date
        ? snapshot.windowFrom
        : date,
      windowTo: snapshot?.windowTo && snapshot.windowTo > date
        ? snapshot.windowTo
        : date,
      tournaments,
      tournamentsCount: tournaments.length,
      refreshReason: reason,
      dateLastSuccessfulAt: {
        ...(snapshot?.dateLastSuccessfulAt ?? {}),
        [date]: generatedAt
      }
    };
  }

  private async persistSnapshot(snapshot: VivaTournamentSnapshot): Promise<boolean> {
    if (!this.mongoUri) {
      return false;
    }
    try {
      const collection = await this.collection();
      await collection.updateOne(
        { key: this.snapshotKey },
        { $set: snapshot },
        { upsert: true }
      );
      return true;
    } catch (error) {
      this.logger.warn(`Failed to persist Viva tournament snapshot: ${String(error)}`);
      if (isMongoIndexReadinessError(error)) throw error;
      return false;
    }
  }

  private async collection(ensureIndexes = true): Promise<Collection<VivaTournamentSnapshotDocument>> {
    if (!this.mongoUri) {
      throw new Error('Viva tournament snapshot MongoDB is not configured');
    }
    if (!this.client) {
      this.client = new MongoClient(this.mongoUri, {
        serverSelectionTimeoutMS: 2000,
        maxPoolSize: 4
      });
      await this.client.connect();
      this.db = this.client.db(this.mongoDbName);
    }

    const collection = this.requireDb().collection<VivaTournamentSnapshotDocument>(this.collectionName);
    if (ensureIndexes && !this.indexesEnsured) {
      try {
        await ensureMongoIndex(collection, { key: 1 }, { unique: true });
        await ensureMongoIndex(collection, { lastSuccessfulAt: -1 });
      } catch (error) {
        if (isMongoIndexReadinessError(error)) throw error;
        this.logger.warn(`Failed to ensure Viva tournament snapshot indexes: ${String(error)}`);
      }
      this.indexesEnsured = true;
    }
    return collection;
  }

  private requireDb(): Db {
    if (!this.db) {
      throw new Error('Viva tournament snapshot MongoDB is not connected');
    }
    return this.db;
  }

  private toSnapshot(document: VivaTournamentSnapshotDocument | null): VivaTournamentSnapshot | undefined {
    if (!document || !Array.isArray(document.tournaments)) {
      return undefined;
    }
    const generatedAt = this.normalizeString(document.generatedAt);
    const lastSuccessfulAt = this.normalizeString(document.lastSuccessfulAt);
    const windowFrom = this.normalizeDateKey(document.windowFrom);
    const windowTo = this.normalizeDateKey(document.windowTo);
    if (!generatedAt || !lastSuccessfulAt || !windowFrom || !windowTo) {
      return undefined;
    }

    return {
      key: this.snapshotKey,
      generatedAt,
      lastSuccessfulAt,
      windowFrom,
      windowTo,
      tournaments: document.tournaments,
      tournamentsCount: document.tournaments.length,
      refreshReason: this.normalizeString(document.refreshReason) ?? 'persisted',
      dateLastSuccessfulAt: this.normalizeDateFreshnessRecord(document.dateLastSuccessfulAt)
    };
  }

  private coversOptions(
    snapshot: VivaTournamentSnapshot,
    options?: VivaTournamentSnapshotListOptions
  ): boolean {
    const date = this.normalizeDateKey(options?.date);
    if (date) {
      return date >= snapshot.windowFrom && date <= snapshot.windowTo;
    }

    const from = this.normalizeDateKey(options?.from);
    const to = this.normalizeDateKey(options?.to);
    if (from && from < snapshot.windowFrom) {
      return false;
    }
    if (to && to > snapshot.windowTo) {
      return false;
    }
    return true;
  }

  private filterTournaments(
    tournaments: Tournament[],
    options?: VivaTournamentSnapshotListOptions
  ): Tournament[] {
    const date = this.normalizeDateKey(options?.date);
    const from = this.normalizeDateKey(options?.from);
    const to = this.normalizeDateKey(options?.to);
    return tournaments.filter((tournament) => {
      const tournamentDate = this.normalizeDateKey(tournament.startsAt ?? tournament.createdAt);
      if (!tournamentDate) {
        return !date && !from && !to;
      }
      if (date && tournamentDate !== date) {
        return false;
      }
      if (from && tournamentDate < from) {
        return false;
      }
      if (to && tournamentDate > to) {
        return false;
      }
      return true;
    });
  }

  private buildRefreshResult(
    reason: VivaTournamentSnapshotRefreshResult['reason'],
    snapshot?: VivaTournamentSnapshot | null,
    refreshed = false,
    snapshotAgeMs = this.resolveSnapshotAgeMs(snapshot ?? undefined)
  ): VivaTournamentSnapshotRefreshResult {
    return {
      enabled: this.refreshEnabled || this.readModelEnabled,
      refreshed,
      reason,
      snapshotAvailable: Boolean(snapshot),
      ...(snapshotAgeMs !== undefined ? { snapshotAgeMs } : {}),
      ...(snapshot?.lastSuccessfulAt ? { lastSuccessfulAt: snapshot.lastSuccessfulAt } : {})
    };
  }

  private buildDayRevalidationResult(
    reason: VivaTournamentSnapshotDayRevalidationResult['reason'],
    date: string,
    scheduled: boolean,
    refreshed: boolean,
    snapshot = this.snapshot,
    retryAfterMs?: number
  ): VivaTournamentSnapshotDayRevalidationResult {
    const snapshotAgeMs = this.resolveSnapshotAgeMs(snapshot, Date.now(), date);
    const lastSuccessfulAt = this.resolveLastSuccessfulAt(snapshot, date);
    return {
      enabled: this.publicDateRevalidationEnabled,
      scheduled,
      refreshed,
      reason,
      date,
      snapshotAvailable: Boolean(snapshot),
      ...(snapshotAgeMs !== undefined ? { snapshotAgeMs } : {}),
      ...(lastSuccessfulAt ? { lastSuccessfulAt } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
    };
  }

  private buildDayRevalidationFromRefresh(
    result: VivaTournamentSnapshotDayRefreshResult
  ): VivaTournamentSnapshotDayRevalidationResult {
    return this.buildDayRevalidationResult(
      result.refreshed ? 'refreshed' : 'refresh_failed',
      result.date,
      false,
      result.refreshed,
      this.snapshot,
      result.retryAfterMs
    );
  }

  private resolveSnapshotAgeMs(
    snapshot?: VivaTournamentSnapshot,
    now = Date.now(),
    date?: string
  ): number | undefined {
    const lastSuccessfulAt = this.resolveLastSuccessfulAt(snapshot, date);
    const lastSuccessfulAtMs = lastSuccessfulAt
      ? Date.parse(lastSuccessfulAt)
      : undefined;
    return lastSuccessfulAtMs !== undefined && Number.isFinite(lastSuccessfulAtMs)
      ? Math.max(0, now - lastSuccessfulAtMs)
      : undefined;
  }

  private resolveLastSuccessfulAt(
    snapshot?: VivaTournamentSnapshot,
    date?: string
  ): string | undefined {
    const normalizedDate = this.normalizeDateKey(date);
    return (
      normalizedDate
        ? this.normalizeString(snapshot?.dateLastSuccessfulAt?.[normalizedDate])
        : undefined
    ) ?? snapshot?.lastSuccessfulAt;
  }

  private normalizeDateFreshnessRecord(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }
    const result: Record<string, string> = {};
    Object.entries(value).forEach(([rawDate, rawTimestamp]) => {
      const date = this.normalizeDateKey(rawDate);
      const timestamp = this.normalizeString(String(rawTimestamp ?? ''));
      if (date && timestamp && Number.isFinite(Date.parse(timestamp))) {
        result[date] = timestamp;
      }
    });
    return result;
  }

  private resolveRefreshIntervalMs(now: number): number {
    return this.isActiveMode(now)
      ? this.activeRefreshIntervalMs
      : this.idleRefreshIntervalMs;
  }

  private isActiveMode(now: number): boolean {
    return this.lastPublicReadAt !== undefined && now - this.lastPublicReadAt <= this.activeWindowMs;
  }

  private toMoscowDateKey(date: Date): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Moscow',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  }

  private requireManualRefreshRange(from: string, to: string): string[] {
    const normalizedFrom = this.normalizeDateKey(from);
    const normalizedTo = this.normalizeDateKey(to);
    if (
      !normalizedFrom
      || !normalizedTo
      || normalizedFrom !== from
      || normalizedTo !== to
      || this.toDateKey(this.dateFromKey(normalizedFrom)) !== normalizedFrom
      || this.toDateKey(this.dateFromKey(normalizedTo)) !== normalizedTo
    ) {
      throw new Error('Manual Viva tournament refresh range requires valid YYYY-MM-DD dates');
    }
    if (normalizedFrom > normalizedTo) {
      throw new Error('Manual Viva tournament refresh range must have from <= to');
    }

    const dates: string[] = [];
    let cursor = normalizedFrom;
    while (cursor <= normalizedTo) {
      dates.push(cursor);
      if (dates.length > VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS) {
        throw new Error(
          `Manual Viva tournament refresh range cannot exceed ${VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS} days`
        );
      }
      cursor = this.addDays(cursor, 1);
    }
    return dates;
  }

  private addDays(dateKey: string, days: number): string {
    const date = this.dateFromKey(dateKey);
    date.setUTCDate(date.getUTCDate() + days);
    return this.toDateKey(date);
  }

  private dateFromKey(dateKey: string): Date {
    const [year, month, day] = dateKey.split('-').map((item) => Number(item));
    if (
      !Number.isFinite(year)
      || !Number.isFinite(month)
      || !Number.isFinite(day)
    ) {
      return new Date();
    }
    return new Date(Date.UTC(year, month - 1, day));
  }

  private toDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private normalizeDateKey(value?: string): string | undefined {
    const normalized = this.normalizeString(value);
    if (!normalized) {
      return undefined;
    }
    const dateKey = normalized.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    return dateKey ?? undefined;
  }

  private normalizeString(value?: string): string | undefined {
    const normalized = String(value ?? '').trim();
    return normalized || undefined;
  }

  private formatError(error: unknown): string {
    if (error instanceof Error) {
      return `${error.name}: ${error.message}`;
    }
    return String(error);
  }

  private readPositiveNumberEnv(name: string, fallback: number): number {
    const parsed = Number(process.env[name] ?? '');
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return fallback;
    }
    return Math.trunc(parsed);
  }

  private readBooleanEnv(name: string, fallback: boolean): boolean {
    const raw = this.normalizeString(process.env[name])?.toLowerCase();
    if (!raw) {
      return fallback;
    }
    if (['1', 'true', 'yes', 'on'].includes(raw)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(raw)) {
      return false;
    }
    return fallback;
  }
}
