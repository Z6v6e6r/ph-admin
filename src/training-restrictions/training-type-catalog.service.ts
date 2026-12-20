import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException
} from '@nestjs/common';
import {
  VivaAdminService,
  VivaExerciseTypeCatalogError
} from '../integrations/viva/viva-admin.service';
import { TrainingRestrictionsRepository } from './training-restrictions.repository';
import {
  TrainingTypeCatalogEntry,
  TrainingTypeCatalogRefreshFailure,
  TrainingTypeCatalogSnapshotDocument,
  TrainingTypeCatalogView,
  trainingRestrictionsTenantId
} from './training-restrictions.types';

const DEFAULT_MAX_ADMISSION_STALENESS_MS = 86_400_000;

export type TrainingTypeCatalogResult = {
  view: TrainingTypeCatalogView;
  types: TrainingTypeCatalogEntry[];
  snapshot: TrainingTypeCatalogSnapshotDocument | null;
};

@Injectable()
export class TrainingTypeCatalogService {
  private readonly logger = new Logger(TrainingTypeCatalogService.name);
  private readonly tenantId = trainingRestrictionsTenantId();
  private readonly maxAdmissionStalenessMs = this.readPositiveInteger(
    process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS,
    DEFAULT_MAX_ADMISSION_STALENESS_MS
  );
  private unpublishedFailure: TrainingTypeCatalogRefreshFailure | null = null;
  private refreshInFlight: Promise<TrainingTypeCatalogResult> | null = null;

  constructor(
    private readonly repository: TrainingRestrictionsRepository,
    @Optional() private readonly vivaAdminService?: VivaAdminService
  ) {}

  async getCatalog(): Promise<TrainingTypeCatalogResult> {
    try {
      await this.repository.connect();
      return await this.readStoredCatalog();
    } catch (error) {
      return this.unavailable(this.summarizeError(error, 'TRAINING_CATALOG_STORE_UNAVAILABLE'));
    }
  }

  refreshCatalog(): Promise<TrainingTypeCatalogResult> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.fetchAndStoreCatalog().finally(() => {
        this.refreshInFlight = null;
      });
    }
    return this.refreshInFlight;
  }

  async requireGroupType(typeId: number): Promise<TrainingTypeCatalogEntry> {
    return this.selectGroupType(await this.getCatalog(), typeId);
  }

  async requireGroupDirection(
    typeId: number,
    directionId: number
  ): Promise<TrainingTypeCatalogEntry> {
    return this.selectGroupDirection(await this.getCatalog(), typeId, directionId).type;
  }

  async requireAdmissionGroupType(typeId: number): Promise<TrainingTypeCatalogEntry> {
    const result = await this.getCatalog();
    if (result.view.source !== 'LIVE') {
      throw new ServiceUnavailableException({
        code: 'TRAINING_TYPE_CATALOG_UNAVAILABLE',
        message: 'Admission requires a fresh, successful Viva catalogue refresh'
      });
    }
    return this.selectGroupType(result, typeId);
  }

  async requireAdmissionGroupDirection(
    typeId: number,
    directionId: number
  ): Promise<TrainingTypeCatalogEntry> {
    const result = await this.getCatalog();
    if (result.view.source !== 'LIVE') {
      throw new ServiceUnavailableException({
        code: 'TRAINING_TYPE_CATALOG_UNAVAILABLE',
        message: 'Admission requires a fresh, successful Viva catalogue refresh'
      });
    }
    return this.selectGroupDirection(result, typeId, directionId).type;
  }

  /**
   * The provider may repeat a type id while paging. A repeated id must never become a
   * second CUP row or a second rule target, so the catalogue keeps one entry per id and
   * the newest provider record wins.
   */
  private dedupeTypes(types: TrainingTypeCatalogEntry[]): TrainingTypeCatalogEntry[] {
    const byId = new Map<number, TrainingTypeCatalogEntry>();
    for (const type of types) {
      if (!Number.isFinite(type.typeId)) continue;
      const normalized: TrainingTypeCatalogEntry = { ...type, typeId: Math.trunc(type.typeId) };
      if (Array.isArray(type.directions)) {
        // A repeated provider record wins as a whole; within one record a repeated
        // direction id also keeps the newest entry. Direction ids are scoped by type.
        const directions = new Map<number, NonNullable<TrainingTypeCatalogEntry['directions']>[number]>();
        for (const direction of type.directions) {
          if (!Number.isInteger(direction.directionId) || direction.directionId <= 0) continue;
          directions.set(direction.directionId, {
            ...direction,
            directionId: Math.trunc(direction.directionId)
          });
        }
        normalized.directions = Array.from(directions.values()).sort(
          (left, right) => left.directionId - right.directionId
        );
        normalized.directionCount = normalized.directions.length;
      }
      byId.set(normalized.typeId, normalized);
    }
    return Array.from(byId.values()).sort((left, right) => left.typeId - right.typeId);
  }

  private selectGroupType(
    result: TrainingTypeCatalogResult,
    typeId: number
  ): TrainingTypeCatalogEntry {
    if (result.view.source === 'UNAVAILABLE') {
      throw new ServiceUnavailableException({
        code: 'TRAINING_TYPE_CATALOG_UNAVAILABLE',
        message: 'Viva exercise type catalog is unavailable'
      });
    }
    const type = result.types.find((entry) => entry.typeId === typeId);
    if (!type) {
      throw new NotFoundException({
        code: 'TRAINING_TYPE_NOT_FOUND',
        message: 'Viva exercise type is not present in the catalog'
      });
    }
    if (type.deleted) {
      throw new ConflictException({
        code: 'TRAINING_TYPE_DELETED',
        message: 'Viva exercise type is deleted'
      });
    }
    if (String(type.format).toUpperCase() !== 'GROUP') {
      throw new BadRequestException({
        code: 'TRAINING_TYPE_NOT_GROUP',
        message: 'Training restrictions apply to group-format Viva types only'
      });
    }
    return type;
  }

  private selectGroupDirection(
    result: TrainingTypeCatalogResult,
    typeId: number,
    directionId: number
  ): { type: TrainingTypeCatalogEntry; direction: NonNullable<TrainingTypeCatalogEntry['directions']>[number] } {
    const type = this.selectGroupType(result, typeId);
    if (!Array.isArray(type.directions)) {
      throw new ServiceUnavailableException({
        code: 'TRAINING_DIRECTION_CATALOG_UNAVAILABLE',
        message: 'The saved Viva catalogue has no direction list; refresh the catalogue first'
      });
    }
    const direction = type.directions.find((entry) => entry.directionId === directionId);
    if (!direction) {
      throw new NotFoundException({
        code: 'TRAINING_DIRECTION_NOT_FOUND',
        message: 'Viva direction is not present in this exercise type'
      });
    }
    if (direction.deleted) {
      throw new ConflictException({
        code: 'TRAINING_DIRECTION_DELETED',
        message: 'Viva direction is deleted'
      });
    }
    return { type, direction };
  }

  private directionsReady(types: TrainingTypeCatalogEntry[]): boolean {
    return types
      .filter((type) => String(type.format).toUpperCase() === 'GROUP' && !type.deleted)
      .every((type) => Array.isArray(type.directions));
  }

  private async fetchAndStoreCatalog(): Promise<TrainingTypeCatalogResult> {
    try {
      await this.repository.connect();
    } catch (error) {
      return this.unavailable(this.summarizeError(error, 'TRAINING_CATALOG_STORE_UNAVAILABLE'));
    }

    let snapshot: TrainingTypeCatalogSnapshotDocument;
    try {
      if (!this.vivaAdminService) {
        return await this.recordRefreshFailure('VIVA_NOT_CONFIGURED');
      }
      // LEVEL-D03: refreshCatalog is reachable only from the staff "Обновить" action, so
      // it may obtain the configured admin token through the standard Viva auth path.
      const live = await this.vivaAdminService.listExerciseTypes({ allowCredentialIssue: true });
      this.assertUsableLiveCatalog(live);
      snapshot = {
        tenantId: this.tenantId,
        observedAt: live.observedAt,
        fetchedAt: new Date().toISOString(),
        source: 'VIVA',
        providerRequest: live.request,
        types: this.dedupeTypes(live.types)
      };
      if (!this.isFresh(snapshot)) {
        return await this.recordRefreshFailure('TRAINING_CATALOG_STALE');
      }
    } catch (error) {
      return this.recordRefreshFailure(this.summarizeError(error, 'VIVA_UNAVAILABLE'));
    }

    try {
      await this.repository.saveCatalog(snapshot);
      return await this.readStoredCatalog();
    } catch (error) {
      this.logger.warn('Could not persist or read back the Viva training catalog');
      return this.recordRefreshFailure('TRAINING_CATALOG_STORE_UNAVAILABLE');
    }
  }

  private async recordRefreshFailure(errorCode: string): Promise<TrainingTypeCatalogResult> {
    const failure = { at: new Date().toISOString(), errorCode };
    try {
      await this.repository.markCatalogRefreshFailed(this.tenantId, failure);
      this.unpublishedFailure = null;
    } catch {
      this.unpublishedFailure = failure;
      this.logger.warn('Could not persist the Viva training catalog refresh error');
    }
    return this.readStoredCatalog(errorCode).catch(() => this.unavailable(errorCode));
  }

  private async readStoredCatalog(refreshError?: string): Promise<TrainingTypeCatalogResult> {
    const snapshot = await this.repository.latestCatalog(this.tenantId);
    if (!snapshot) return this.unavailable(refreshError ?? this.unpublishedFailure?.errorCode ?? 'TRAINING_CATALOG_NOT_REFRESHED');
    let errorCode = refreshError ?? snapshot.refreshFailure?.errorCode ?? null;
    if (snapshot.tenantId !== this.tenantId) {
      return this.unavailable('VIVA_CATALOG_INVALID');
    }
    if (snapshot.source !== 'VIVA') {
      return this.unavailable(errorCode ?? 'VIVA_CATALOG_INVALID');
    }
    try {
      this.assertUsableLiveCatalog({
        observedAt: snapshot.observedAt,
        request: snapshot.providerRequest,
        types: snapshot.types
      }, false);
    } catch (error) {
      return this.unavailable(refreshError ?? this.summarizeError(error, 'VIVA_CATALOG_INVALID'));
    }
    const directionsReady = this.directionsReady(snapshot.types);
    if (this.unpublishedFailure) {
      if (snapshot.fetchedAt > this.unpublishedFailure.at) this.unpublishedFailure = null;
      else errorCode ??= this.unpublishedFailure.errorCode;
    }
    if (!errorCode && !this.isFresh(snapshot)) errorCode = 'TRAINING_CATALOG_STALE';
    return {
      view: {
        source: errorCode ? 'CACHED' : 'LIVE',
        tenantId: this.tenantId,
        observedAt: snapshot.observedAt,
        fetchedAt: snapshot.fetchedAt,
        stale: Boolean(errorCode),
        errorCode,
        directionsReady
      },
      types: snapshot.types,
      snapshot
    };
  }

  private isFresh(snapshot: TrainingTypeCatalogSnapshotDocument): boolean {
    const now = Date.now();
    return [snapshot.observedAt, snapshot.fetchedAt].every((timestamp) => {
      const ageMs = now - Date.parse(timestamp);
      return ageMs >= 0 && ageMs <= this.maxAdmissionStalenessMs;
    });
  }

  /**
   * LEVEL-02: a provider answer is admitted as LIVE only when it is complete, GET-only,
   * well-formed and stamped with a usable observation time. A partial or malformed page
   * must never be shown as a successful refresh.
   */
  private assertUsableLiveCatalog(live: {
    observedAt: string;
    request: TrainingTypeCatalogSnapshotDocument['providerRequest'];
    types: TrainingTypeCatalogEntry[];
  }, requireDirections = true): void {
    if (!live || !Array.isArray(live.types)) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        'the live catalogue is not a types array'
      );
    }
    if (live.request?.method !== 'GET' || live.request.path !== '/api/v1/exercises/types') {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        'the catalogue read was not GET-only'
      );
    }
    if (live.types.length === 0) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_EMPTY',
        'the live catalogue has no exercise types'
      );
    }
    if (!Number.isFinite(Date.parse(String(live.observedAt ?? '')))) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        'the live catalogue has no usable observedAt'
      );
    }
    for (const type of live.types) {
      if (
        !type ||
        !Number.isInteger(type.typeId) ||
        type.typeId <= 0 ||
        typeof type.name !== 'string' ||
        !type.name.trim()
      ) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INVALID',
          'the live catalogue contains a malformed exercise type'
        );
      }
      const group = String(type.format).toUpperCase() === 'GROUP';
      if (group && requireDirections && !Array.isArray(type.directions)) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INCOMPLETE',
          'the live catalogue has a group type without a direction list'
        );
      }
      if (type.directions !== undefined) {
        if (!Array.isArray(type.directions)) {
          throw new VivaExerciseTypeCatalogError(
            'VIVA_CATALOG_INVALID',
            'the live catalogue has a non-array direction list'
          );
        }
        const seen = new Set<number>();
        for (const direction of type.directions) {
          if (
            !direction ||
            !Number.isInteger(direction.directionId) ||
            direction.directionId <= 0 ||
            typeof direction.name !== 'string' ||
            !direction.name.trim()
          ) {
            throw new VivaExerciseTypeCatalogError(
              'VIVA_CATALOG_INVALID',
              'the live catalogue contains a malformed direction'
            );
          }
          if (seen.has(direction.directionId)) {
            throw new VivaExerciseTypeCatalogError(
              'VIVA_CATALOG_INVALID',
              'the live catalogue repeats a direction id inside one type'
            );
          }
          seen.add(direction.directionId);
        }
        if (type.directionCount > type.directions.length) {
          throw new VivaExerciseTypeCatalogError(
            'VIVA_CATALOG_INCOMPLETE',
            'the live catalogue reports more directions than it delivered'
          );
        }
      }
    }
  }

  private unavailable(errorCode: string): TrainingTypeCatalogResult {
    return {
      view: {
        source: 'UNAVAILABLE',
        tenantId: this.tenantId,
        observedAt: null,
        fetchedAt: null,
        stale: true,
        errorCode,
        directionsReady: false
      },
      types: [],
      snapshot: null
    };
  }

  private summarizeError(error: unknown, fallback: string): string {
    const status = (error as { status?: unknown; providerStatus?: unknown })?.status
      ?? (error as { providerStatus?: unknown })?.providerStatus;
    if (typeof status === 'number' && Number.isFinite(status)) {
      return `VIVA_HTTP_${status}`;
    }
    // A catalogue that is empty, truncated or malformed is reported as such: it is not
    // "Viva is down" and it is definitely not a successful LIVE refresh.
    const code = (error as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('VIVA_CATALOG_')) {
      return code;
    }
    const message = error instanceof Error ? error.message : '';
    if (/token|credential|not configured/i.test(message)) return 'VIVA_NOT_CONFIGURED';
    return fallback;
  }

  private readPositiveInteger(value: unknown, fallback: number): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.trunc(parsed);
  }
}
