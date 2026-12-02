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
  VivaExerciseTypeCatalog,
  VivaExerciseTypeCatalogError
} from '../integrations/viva/viva-admin.service';
import { TrainingRestrictionsRepository } from './training-restrictions.repository';
import {
  TrainingTypeCatalogEntry,
  TrainingTypeCatalogSnapshotDocument,
  TrainingTypeCatalogView,
  trainingRestrictionsTenantId
} from './training-restrictions.types';

const DEFAULT_CATALOG_TTL_MS = 600_000;
const FAILED_CATALOG_TTL_MS = 30_000;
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
  private readonly ttlMs = this.readPositiveInteger(
    process.env.TRAINING_TYPE_CATALOG_TTL_MS,
    DEFAULT_CATALOG_TTL_MS
  );
  private readonly maxAdmissionStalenessMs = this.readPositiveInteger(
    process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS,
    DEFAULT_MAX_ADMISSION_STALENESS_MS
  );
  private cached: { result: TrainingTypeCatalogResult; expiresAt: number } | null = null;
  private inflight: Promise<TrainingTypeCatalogResult> | null = null;

  constructor(
    private readonly repository: TrainingRestrictionsRepository,
    @Optional() private readonly vivaAdminService?: VivaAdminService
  ) {}

  /**
   * LEVEL-02 RC-AUTH: the default catalogue refresh is a read, so it only uses existing
   * Viva authorization and refuses before issuing a credential. An explicit operator
   * refresh passes allowCredentialIssue, because that action is a deliberate, authorized
   * request rather than a passive read.
   */
  async getCatalog(
    forceRefresh = false,
    options: { allowCredentialIssue?: boolean } = {}
  ): Promise<TrainingTypeCatalogResult> {
    const now = Date.now();
    if (!forceRefresh && this.cached && this.cached.expiresAt > now) {
      return this.cached.result;
    }
    if (!forceRefresh && this.inflight) {
      return this.inflight;
    }
    const pending = this.resolveCatalog(forceRefresh, options).finally(() => {
      if (this.inflight === pending) this.inflight = null;
    });
    this.inflight = pending;
    return pending;
  }

  async requireGroupType(typeId: number): Promise<TrainingTypeCatalogEntry> {
    const result = await this.getCatalog(false);
    return this.selectGroupType(result, typeId);
  }

  /**
   * Admission path used by the eligibility guard. Only a live provider response is
   * authority: a cached snapshot is a display/admin fallback, so a missing rule is
   * never inferred from it, and the guard fails closed until the provider answers.
   */
  async requireAdmissionGroupType(typeId: number): Promise<TrainingTypeCatalogEntry> {
    const result = await this.getCatalog(false);
    this.assertLiveForAdmission(result);
    return this.selectGroupType(result, typeId);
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
      byId.set(Math.trunc(type.typeId), type);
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

  private assertLiveForAdmission(result: TrainingTypeCatalogResult): void {
    if (result.view.source !== 'LIVE') {
      this.logger.warn(
        `Training type catalog source=${result.view.source} is not admissible; the guard fails closed`
      );
      throw new ServiceUnavailableException({
        code: 'TRAINING_TYPE_CATALOG_UNAVAILABLE',
        message: 'Admission requires a live Viva exercise type catalog response'
      });
    }
    const observedAt = Date.parse(String(result.view.observedAt ?? ''));
    const fetchedAt = Date.parse(String(result.view.fetchedAt ?? ''));
    const timestamps = [observedAt, fetchedAt].filter((value) => Number.isFinite(value));
    // Use the oldest known timestamp: a recent fetch of provider data stamped long
    // ago is still stale evidence. Unknown/future age is not authority either.
    const oldest = timestamps.length > 0 ? Math.min(...timestamps) : Number.NaN;
    const ageMs = Number.isFinite(oldest) ? Date.now() - oldest : Number.POSITIVE_INFINITY;
    if (ageMs >= 0 && ageMs <= this.maxAdmissionStalenessMs) return;
    this.logger.warn(
      `Training type catalog live observation age ${Number.isFinite(ageMs) ? ageMs + 'ms' : 'unknown'} ` +
        `exceeds the admission bound ${this.maxAdmissionStalenessMs}ms; the guard fails closed`
    );
    throw new ServiceUnavailableException({
      code: 'TRAINING_TYPE_CATALOG_UNAVAILABLE',
      message: 'Viva exercise type catalog observation is outside the admission freshness bound'
    });
  }

  private async resolveCatalog(
    forceRefresh: boolean,
    options: { allowCredentialIssue?: boolean } = {}
  ): Promise<TrainingTypeCatalogResult> {
    try {
      await this.repository.connect();
    } catch (error) {
      return this.unavailable(this.summarizeError(error, 'TRAINING_CATALOG_STORE_UNAVAILABLE'));
    }

    if (this.vivaAdminService) {
      try {
        const live = await this.vivaAdminService.listExerciseTypes({
          allowCredentialIssue: options.allowCredentialIssue === true
        });
        this.assertUsableLiveCatalog(live);
        const deduped = this.dedupeTypes(live.types);
        if (deduped.length === 0) {
          throw new VivaExerciseTypeCatalogError(
            'VIVA_CATALOG_EMPTY',
            'the live catalogue has no unambiguous exercise types'
          );
        }
        const snapshot: TrainingTypeCatalogSnapshotDocument = {
          tenantId: this.tenantId,
          observedAt: live.observedAt,
          fetchedAt: new Date().toISOString(),
          source: 'VIVA',
          providerRequest: live.request,
          types: deduped
        };
        await this.repository.saveCatalog(snapshot).catch((error) => {
          this.logger.warn(
            `Training type catalog snapshot was not stored: ${this.summarizeError(error, 'STORE_FAILED')}`
          );
        });
        return this.remember({
          view: {
            source: 'LIVE',
            tenantId: this.tenantId,
            observedAt: snapshot.observedAt,
            fetchedAt: snapshot.fetchedAt,
            stale: false,
            errorCode: null
          },
          types: snapshot.types,
          snapshot
        }, this.ttlMs);
      } catch (error) {
        const errorCode = this.summarizeError(error, 'VIVA_UNAVAILABLE');
        const stored = await this.repository
          .latestCatalog(this.tenantId)
          .catch(() => null);
        if (stored) {
          return this.remember({
            view: {
              source: 'CACHED',
              tenantId: this.tenantId,
              observedAt: stored.observedAt,
              fetchedAt: stored.fetchedAt,
              stale: true,
              errorCode
            },
            types: stored.types,
            snapshot: stored
          }, FAILED_CATALOG_TTL_MS);
        }
        return this.unavailable(errorCode);
      }
    }

    const stored = await this.repository.latestCatalog(this.tenantId).catch(() => null);
    if (stored) {
      return this.remember({
        view: {
          source: 'CACHED',
          tenantId: this.tenantId,
          observedAt: stored.observedAt,
          fetchedAt: stored.fetchedAt,
          stale: true,
          errorCode: 'VIVA_NOT_CONFIGURED'
        },
        types: stored.types,
        snapshot: stored
      }, FAILED_CATALOG_TTL_MS);
    }
    return this.unavailable('VIVA_NOT_CONFIGURED');
  }

  /**
   * LEVEL-02: a provider answer is admitted as LIVE only when it is complete, GET-only,
   * well-formed and stamped with a usable observation time. A partial or malformed page
   * must never be shown as a successful refresh.
   */
  private assertUsableLiveCatalog(live: VivaExerciseTypeCatalog): void {
    if (!live || !Array.isArray(live.types)) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        'the live catalogue is not a types array'
      );
    }
    if (live.request?.method !== 'GET') {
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
    }
  }

  private unavailable(errorCode: string): TrainingTypeCatalogResult {
    return this.remember({
      view: {
        source: 'UNAVAILABLE',
        tenantId: this.tenantId,
        observedAt: null,
        fetchedAt: null,
        stale: true,
        errorCode
      },
      types: [],
      snapshot: null
    }, FAILED_CATALOG_TTL_MS);
  }

  private remember(result: TrainingTypeCatalogResult, ttlMs: number): TrainingTypeCatalogResult {
    this.cached = { result, expiresAt: Date.now() + ttlMs };
    return result;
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
