import { mirrorStations, type MirrorStation } from './mirror-stations';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException
} from '@nestjs/common';
import { createHash } from 'crypto';
import type { BreakChange, prepareBreak } from '../../scheduling/viva-break-command';
import { verifyPlayerTenant, type PlayerScope } from './viva-player-tenant';
import { playerAccount, readPlayerCard, type CardResult } from './viva-player-card';
import { Collection, Db, MongoClient } from 'mongodb';
import { DEFAULT_DIALOGS_MONGODB_DB } from '../../common/constants/dialogs-mongo.constants';
import { ensureMongoIndex, isMongoIndexReadinessError } from '../../common/mongo-index.guard';
import { RESIDENCY_PRODUCT_ID } from '../../subscriptions/residency-booking-policy';
import { evaluate, identify } from '../../subscriptions/checkout-policy';
import { confirmedResidencyPromos, residencyPromoAmount, type InvoiceJournal } from '../../subscriptions/direct-invoice';
import { PAID_RESIDENCY_ORDER_AMOUNT_MINOR, confirmedFreeResidency, exactProviderId, hasConfirmedResidencyCard, normalizeResidencyProviderFacts, providerObject, residencyClientAliases,
  listedResidencyPayment, ResidencyPaymentReference, residencyFailure, residencyTransactionAliases, validateResidencyPublicPayment } from '../../subscriptions/residency-provider-observation';
import type { TournamentMechanicsParticipant } from '../../tournaments/tournaments.types';
import { VIVA_RESIDENT_DAY_SERVICE } from '../../tournaments/residency-7291-viva-evidence';

// Identify server-side widget traffic consistently, including preview and the single dispatch.
export const STOREFRONT_USER_AGENT = 'PadlHub-LK-Subscription-Checkout/1.0';

export const ZAVIDOVO_STUDIO_ID = mirrorStations.Zavidovo.studio;
const SCHEDULE_USER_AGENT = 'PadlHub/1.0';
export const ZAVIDOVO_RENTALS = mirrorStations.Zavidovo.rentals;

type ResidencyAdminReader = (path: string) => Promise<Record<string, unknown>>;

export type VivaClientCabinetStatus = 'FOUND' | 'NOT_FOUND' | 'DISABLED';

export interface VivaClientCabinetLookup {
  phone: string;
  status: VivaClientCabinetStatus;
  vivaClientId?: string;
  vivaCabinetUrl?: string;
  displayName?: string;
  avatarUrl?: string | null;
}

export interface VivaAdminClientProfile {
  clientId: string;
  displayName?: string;
  avatarUrl: string | null;
  phone?: string;
}

export interface VivaAdminClientSearchResult {
  clientId: string;
  clientLabel?: string;
  clientDetails?: string;
  relevanceScore?: number;
  familyMembers: Record<string, unknown>[];
}

export interface VivaAdminClientRatingFieldSnapshot {
  fieldId: string;
  values: string[];
}

export interface VivaAdminClientRatingSnapshot {
  clientId: string;
  phone?: string;
  displayName?: string;
  vivaCabinetUrl: string;
  levelNumeric?: number;
  fields: {
    levelNumeric: VivaAdminClientRatingFieldSnapshot;
  };
}

export interface VivaAdminClientRatingUpdateInput {
  levelNumeric: number;
}

export type VivaAdminClientRatingField = 'LEVEL_NUMERIC';

export interface VivaAdminClientRatingFieldUpdateResult {
  field: VivaAdminClientRatingField;
  fieldId: string;
  requestedValue: string;
  ok: boolean;
  status?: number;
  statusText?: string;
  responseSummary?: string;
  error?: string;
}

export interface VivaAdminClientRatingUpdateResult {
  clientId: string;
  ok: boolean;
  fields: {
    levelNumeric: VivaAdminClientRatingFieldUpdateResult;
  };
}

export interface VivaAdminSettingsSnapshot {
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  username?: string;
  hasStaticToken: boolean;
  hasPassword: boolean;
  source: 'mongo' | 'env' | 'defaults';
  updatedAt?: string;
  updatedBy?: string;
}

export interface UpdateVivaAdminSettingsInput {
  baseUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  username?: string;
  staticToken?: string;
  password?: string;
  updatedBy?: string;
}

export interface VivaAdminTournamentEnergyCheckoutInput {
  clientPhone: string;
  clientId?: string;
  studioId: string;
  paymentMethod: 'SMS';
  baseAmountMinor: number;
  discountAmountMinor: number;
  discountReason: string;
  successUrl?: string;
  failUrl?: string;
  productName?: string;
}

export interface VivaAdminTournamentEnergyCheckoutResult {
  clientId: string;
  productId: string;
  subscriptionId?: string;
  transactionId?: string;
  paymentUrl?: string;
  toPayMinor?: number;
  paymentExpiresAt?: string;
  paid?: boolean;
  raw?: unknown;
}

export interface VivaAdminBookingPaymentCheckoutInput {
  clientPhone: string;
  clientId?: string;
  studioId: string;
  bookingIds: string[];
  paymentMethod: 'SMS' | 'NO_PAYMENT';
  exactResidencyService?: boolean;
  exactFprService?: boolean;
  forbidRedirect?: boolean;
  dispatchBeforeMs?: number;
  beforeResidencyDispatch?: () => Promise<boolean>;
  residencyZeroDispatch?: VivaResidencyZeroDispatch;
  verifiedResidencyBooking?: Record<string, unknown>;
  amountMinor: number;
  baseAmountMinor: number;
  discountAmountMinor: number;
  discountReason: string;
  productId?: string;
  productName?: string;
}

interface VivaResidencyZeroDispatch {
  attemptId: string;
  claim: () => Promise<boolean>;
  recordNotStarted: () => Promise<void>;
}

type ResidencyZeroOperation = 'CREATE_TRANSACTION' | 'CONFIRM_TRANSACTION';
type ResidencyZeroStep = 'VALIDATE_REQUEST' | 'TOKEN' | 'CLIENT' | 'PRODUCT' | 'CONTRACT'
  | 'ADMISSION' | 'CLAIM' | 'ADMISSION_AFTER_CLAIM' | 'FETCH' | 'READ_RESPONSE';
type ResidencyZeroTrace = ReturnType<typeof residencyZeroTrace>;

function residencyZeroTrace(logger: Logger, attemptId: string, operation: ResidencyZeroOperation) {
  let step: ResidencyZeroStep = 'VALIDATE_REQUEST';
  let httpStatus: number | undefined;
  const record = (event: 'POST_STARTED' | 'HTTP_RESPONSE' | 'ACKNOWLEDGED' | 'FAILED', reason?: string) => {
    const data = { activity: 'residency_7291_zero_payment', attemptId, operation, step, event, httpStatus, reason };
    if (event === 'FAILED') logger.warn(data);
    else logger.log(data);
  };
  return {
    enter: (next: ResidencyZeroStep) => { step = next; },
    startPost: () => { step = 'FETCH'; record('POST_STARTED'); },
    onResponse: (status: number) => { step = 'READ_RESPONSE'; httpStatus = status; record('HTTP_RESPONSE'); },
    ack: () => record('ACKNOWLEDGED'),
    fail: (error: unknown) => {
      if (error instanceof VivaAdminHttpError) httpStatus = error.status;
      if (error instanceof VivaAdminRequestRejectedError) httpStatus = error.providerStatus;
      const reason = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
        ? 'TIMEOUT_OR_ABORT' : step === 'FETCH' ? 'TRANSPORT_ERROR'
          : step === 'READ_RESPONSE' && httpStatus && httpStatus < 300 ? 'UNUSABLE_RESPONSE' : 'REJECTED_OR_FAILED';
      record('FAILED', reason);
    }
  };
}

export interface VivaAdminBookingPaymentCheckoutResult {
  clientId: string;
  productId: string;
  bookingIds: string[];
  transactionId?: string;
  paymentUrl?: string;
  toPayMinor?: number;
  paymentExpiresAt?: string;
  paid?: boolean;
  raw?: unknown;
}

export interface VivaExerciseStatusSnapshot {
  id: string;
  rawStatus?: string;
  canceled: boolean;
  timeFrom?: string;
  timeTo?: string;
  participantsCount?: number;
  maxPlayers?: number;
  studioId?: string;
  studioName?: string;
  courtName?: string;
}

export interface VivaExerciseTypeCatalog {
  observedAt: string;
  request: {
    method: 'GET';
    path: string;
    query: string;
    // LEVEL-02: how many GET pages were required to read the complete catalogue.
    pages?: number;
    pageSize?: number;
  };
  studioScope?: { studioId: string; organizationId: string };
  types: Array<{
    typeId: number;
    name: string;
    format: string;
    deleted: boolean;
    showToUser: boolean;
    directionCount: number;
    /**
     * Direction identity is nested under its category. An absent field means the
     * provider shape did not include directions and must not be treated as an
     * empty, unrestricted set.
     */
    directions?: Array<{
      directionId: number;
      name: string;
      deleted: boolean;
    }>;
  }>;
}

export interface VivaSubscriptionProductEvidence {
  provider: 'VIVA';
  providerProductId: string;
  name: string | null;
  type: string | null;
  providerReportedCost: number | null;
  costUnit: 'UNVERIFIED';
  observedAt: string;
  evidenceRef: string;
}

interface VivaClientsSearchResponse {
  content?: Array<Record<string, unknown>>;
}

interface ResidencyEvidenceReadInput {
  clientId: string;
  clientSubscriptionId: string;
  studioId: string;
  deadline?: number;
  requireUniqueTransaction?: boolean;
}

interface VivaTokenResponse {
  access_token?: string;
  expires_in?: number | string;
}

interface VivaLookupCacheEntry {
  expiresAt: number;
  value: VivaClientCabinetLookup;
}

interface VivaAccessTokenCacheEntry {
  playerAccount?: string;
  value: string;
  expiresAt: number;
}

interface VivaAdminClientResolution {
  id: string;
  phone?: string;
  displayName?: string;
  raw?: Record<string, unknown>;
}

interface VivaAdminProductResolution {
  id: string;
  name?: string;
  type?: string;
  costMinor?: number;
  raw?: Record<string, unknown>;
}

class VivaAdminHttpError extends Error {
  constructor(
    readonly status: number,
    path: string
  ) {
    super(`Viva CRM request ${path} failed with status ${status}`);
    this.name = 'VivaAdminHttpError';
  }
}

export type VivaExerciseTypeCatalogErrorCode =
  | 'VIVA_CATALOG_EMPTY'
  | 'VIVA_CATALOG_INCOMPLETE'
  | 'VIVA_CATALOG_INVALID'
  // LEVEL-02 RC-AUTH: the read-only catalogue path has no usable existing authorization
  // and refuses before it would issue a credential (token POST).
  | 'VIVA_CATALOG_AUTH_UNAVAILABLE'
  // LEVEL-02 RC-REDIRECT: the provider answered 3xx, so the catalogue read was refused
  // instead of following a second, unapproved request.
  | 'VIVA_CATALOG_REDIRECT';

/**
 * LEVEL-02: a provider answer is only usable when it is a complete, well-formed set of
 * pages. Anything else fails closed instead of becoming a LIVE catalogue snapshot.
 */
export class VivaExerciseTypeCatalogError extends Error {
  constructor(
    readonly code: VivaExerciseTypeCatalogErrorCode,
    message: string
  ) {
    super(`${code}: ${message}`);
    this.name = 'VivaExerciseTypeCatalogError';
  }
}

class VivaAdminRequestRejectedError extends BadRequestException {
  constructor(readonly providerStatus: number, path: string) {
    super(`Viva CRM request ${path} failed with status ${providerStatus}`);
  }
}

interface VivaAdminTransactionResponseParseResult {
  subscriptionId?: string;
  transactionId?: string;
  paymentUrl?: string;
  toPayMinor?: number;
  paymentExpiresAt?: string;
  paid?: boolean;
}

interface VivaAdminSettingsRecord {
  key: string;
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  username?: string;
  staticToken?: string;
  password?: string;
  updatedAt?: string;
  updatedBy?: string;
}

const VIVA_EXERCISE_TYPE_CATALOG_PATH = '/api/v1/exercises/types';
// LEVEL-D03: the catalogue is read-only. Every catalogue request is a GET page.
const VIVA_EXERCISE_TYPE_CATALOG_PAGE_SIZE = 500;
const VIVA_EXERCISE_TYPE_CATALOG_MAX_PAGES = 40;
const TOURNAMENT_CHECKOUT_REUSE_MIN_REMAINING_MS = 15_000;

@Injectable()
export class VivaAdminService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VivaAdminService.name);
  private readonly mongoUri = String(process.env.MONGODB_URI ?? '').trim();
  private readonly dbName =
    String(
      process.env.VIVA_ADMIN_MONGODB_DB ??
        process.env.MONGODB_DB ??
        DEFAULT_DIALOGS_MONGODB_DB
    ).trim() || DEFAULT_DIALOGS_MONGODB_DB;
  private readonly collectionName =
    String(process.env.VIVA_ADMIN_MONGODB_COLLECTION ?? '').trim() || 'integration_settings';
  private readonly configKey = 'viva_admin';
  private readonly envBaseUrlRaw = String(process.env.VIVA_ADMIN_API_BASE_URL ?? '').trim();
  private readonly envEndUserBaseUrlRaw =
    String(process.env.VIVA_END_USER_API_BASE_URL ?? '').trim();
  private readonly envEndUserWidgetId =
    String(process.env.VIVA_END_USER_WIDGET_ID ?? '').trim() || 'iSkq6G';
  private readonly envStaticToken = String(process.env.VIVA_ADMIN_API_TOKEN ?? '').trim();
  private readonly envTokenUrlRaw = String(process.env.VIVA_ADMIN_TOKEN_URL ?? '').trim();
  private readonly envClientId =
    String(process.env.VIVA_ADMIN_CLIENT_ID ?? '').trim() || 'React-auth-dev';
  private readonly envUsername = String(process.env.VIVA_ADMIN_USERNAME ?? '').trim();
  private readonly envPassword = String(process.env.VIVA_ADMIN_PASSWORD ?? '').trim();
  private readonly cacheTtlMs = this.readPositiveNumberEnv(
    'VIVA_ADMIN_CACHE_TTL_MS',
    10 * 60 * 1000
  );
  private readonly requestTimeoutMs = this.readPositiveNumberEnv(
    'VIVA_ADMIN_TIMEOUT_MS',
    5000
  );
  private readonly cache = new Map<string, VivaLookupCacheEntry>();
  private readonly inflight = new Map<string, Promise<VivaClientCabinetLookup>>();
  private readonly tournamentEnergyCheckoutInflight = new Map<
    string,
    Promise<VivaAdminTournamentEnergyCheckoutResult>
  >();
  private client?: MongoClient;
  private db?: Db;
  private settingsCache: VivaAdminSettingsRecord | null = null;
  private settingsLoaded = false;
  private tokenCache: VivaAccessTokenCacheEntry | null = null;
  private tokenInflight: Promise<string | null> | null = null;
  private missingConfigLogged = false;

  async onModuleInit(): Promise<void> {
    if (!this.mongoUri) {
      this.logger.log('MONGODB_URI is empty. Viva settings persistence disabled; env mode only.');
      return;
    }

    this.client = new MongoClient(this.mongoUri, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 10
    });

    try {
      await this.client.connect();
      this.db = this.client.db(this.dbName);
      await this.ensureIndexes();
      this.logger.log(
        `Viva settings persistence enabled. db=${this.dbName}, collection=${this.collectionName}`
      );
    } catch (error) {
      this.logger.error(`MongoDB connect failed for Viva settings: ${String(error)}`);
      this.db = undefined;
      await this.safeCloseClient();
      if (isMongoIndexReadinessError(error)) throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.safeCloseClient();
  }

  async lookupClientCabinetByPhone(phone?: string): Promise<VivaClientCabinetLookup | null> {
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return null;
    }

    const cached = this.cache.get(normalizedPhone);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const pending = this.inflight.get(normalizedPhone);
    if (pending) {
      return pending;
    }

    const request = this.fetchClientCabinetByPhone(normalizedPhone)
      .catch((error) => {
        this.logger.warn(
          `Failed to resolve Viva client cabinet url for ${this.maskPhoneForLog(normalizedPhone)}: ${this.summarizeLogError(error)}`
        );
        return { phone: normalizedPhone, status: 'NOT_FOUND' as const };
      })
      .then((result) => {
        this.cache.set(normalizedPhone, {
          expiresAt: Date.now() + this.cacheTtlMs,
          value: result
        });
        return result;
      })
      .finally(() => {
        this.inflight.delete(normalizedPhone);
      });

    this.inflight.set(normalizedPhone, request);
    return request;
  }

  async lookupVerifiedPlayer(phone: string, account: string, scope: PlayerScope, signal: AbortSignal): Promise<CardResult> {
    const { config } = await this.getResolvedSettings();
    if (signal.aborted || !account || playerAccount(config) !== account) throw Error('PLAYER_CARD_ACCOUNT');
    // Use the normal CUP login (including its single-flight refresh), rechecking
    // the issuing account before issuing either client GET.
    const token = await this.resolveAccessToken();
    if (!token || this.tokenCache?.value !== token || this.tokenCache.playerAccount !== account ||
        playerAccount((await this.getResolvedSettings()).config) !== account) throw Error('PLAYER_CARD_ACCOUNT');
    const expires = 'shared' in scope
      ? await verifyPlayerTenant(token, config.clientId, scope.shared, signal)
      : undefined;
    const result = await readPlayerCard(token, scope, phone, signal);
    if (expires !== undefined && (Date.now() >= expires ||
        playerAccount((await this.getResolvedSettings()).config) !== account)) throw Error('PLAYER_CARD_SCOPE');
    return result;
  }

  async searchClients(query?: string): Promise<VivaAdminClientSearchResult[]> {
    const normalizedQuery = this.normalizeOptional(query);
    if (!normalizedQuery) {
      throw new BadRequestException('Viva client search query is required');
    }

    const token = await this.requireAccessToken();
    const resolved = await this.getResolvedSettings();
    const payload = await this.fetchAdminJson(
      `/api/v2/search/clients?q=${encodeURIComponent(normalizedQuery)}`,
      token,
      resolved.config.baseUrl
    );

    const clientsById = new Map<string, VivaAdminClientSearchResult>();
    for (const record of this.unwrapRecords(payload)) {
      const clientId = this.extractClientId(record);
      if (!clientId) {
        continue;
      }
      const familyMembers = Array.isArray(record.familyMembers)
        ? record.familyMembers.filter(this.isRecord)
        : [];
      clientsById.set(clientId, {
        clientId,
        clientLabel: this.pickString(record.clientLabel),
        clientDetails: this.pickString(record.clientDetails),
        relevanceScore: this.pickFiniteNumber(record.relevanceScore),
        familyMembers
      });
    }
    return Array.from(clientsById.values());
  }

  /** Exact actor profile only. No cache, phone search, identity fallback or profile mutation. */
  async readTournamentProfileSex(identity: { clientId: string; phone: string }): Promise<'MALE' | 'FEMALE' | null> {
    const clientId = this.normalizeOptional(identity.clientId);
    const phone = this.normalizePhone(identity.phone);
    if (!clientId || !phone) throw new BadRequestException('Tournament profile identity is required');
    const token = await this.requireAccessToken();
    const resolved = await this.getResolvedSettings();
    const baseUrl = this.normalizeBaseUrl(this.envEndUserBaseUrlRaw)
      || this.normalizeBaseUrl(this.envBaseUrlRaw) || resolved.config.baseUrl;
    const widgetId = this.normalizeString(this.envEndUserWidgetId) || 'iSkq6G';
    const url = new URL(`/end-user/api/v1/${encodeURIComponent(widgetId)}/profile`, `${baseUrl}/`).toString();
    const response = await fetch(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`,
        'x-user-id': clientId, 'x-user-phone': phone },
      redirect: 'error', signal: this.buildAbortSignal()
    });
    if (response.status !== 200 || response.redirected || response.url !== url) {
      throw new ServiceUnavailableException('Tournament profile unavailable');
    }
    const profile: unknown = await response.json().catch(() => null);
    if (!this.isRecord(profile) || profile.id !== clientId
      || this.normalizePhone(typeof profile.phone === 'string' ? profile.phone : undefined) !== phone) {
      throw new ServiceUnavailableException('Tournament profile identity mismatch');
    }
    return profile.sex === 'M' ? 'MALE' : profile.sex === 'F' ? 'FEMALE' : null;
  }

  async getClientRating(clientId?: string): Promise<VivaAdminClientRatingSnapshot> {
    throw new BadRequestException('Viva level integration retired; use CUP player ratings');
  }

  /**
   * Read-only display profile for the resident check screen. Uses the existing
   * server-side Viva Admin credential and the existing client read route; it never
   * accepts a client-supplied provider identifier and never writes Viva state.
   */
  async getClientProfile(clientId?: string, requireExactIdentity = false): Promise<VivaAdminClientProfile | null> {
    const normalizedClientId = this.normalizeOptional(clientId);
    if (!normalizedClientId) {
      return null;
    }

    const token = await this.requireAccessToken();
    const resolved = await this.getResolvedSettings();
    const payload = await this.fetchAdminJson(
      `/api/v1/clients/${encodeURIComponent(normalizedClientId)}`,
      token,
      resolved.config.baseUrl
    );
    const client = this.unwrapRecord(payload);
    if (!client) {
      return null;
    }

    if (requireExactIdentity && this.extractClientId(client) !== normalizedClientId) throw new BadRequestException('Client identity could not be verified');

    return {
      clientId: this.extractClientId(client) ?? normalizedClientId,
      displayName: this.extractClientName(client),
      avatarUrl: this.extractClientAvatarUrl(client) ?? null,
      phone: this.extractClientPhone(client)
    };
  }

  async updateClientRating(
    clientId: string | undefined,
    input: VivaAdminClientRatingUpdateInput
  ): Promise<VivaAdminClientRatingUpdateResult> {
    throw new BadRequestException('Viva level integration retired; use CUP player ratings');
  }

  async listExerciseBookings(exerciseId?: string): Promise<Record<string, unknown>[]> {
    const normalizedExerciseId = this.normalizeOptional(exerciseId);
    if (!normalizedExerciseId) {
      return [];
    }

    const token = await this.resolveAccessToken();
    if (!token) {
      return [];
    }

    const resolved = await this.getResolvedSettings();
    const encodedExerciseId = encodeURIComponent(normalizedExerciseId);
    const paths = [
      `/api/v1/exercises/${encodedExerciseId}/bookings?page=0&size=200`,
      `/api/v1/exercises/${encodedExerciseId}/bookings`,
      `/api/v1/group-exercises/${encodedExerciseId}/bookings?page=0&size=200`,
      `/api/v1/group-exercises/${encodedExerciseId}/bookings`,
      `/api/v1/bookings?exerciseId=${encodedExerciseId}&page=0&size=200`,
      `/api/v1/bookings?exercise_id=${encodedExerciseId}&page=0&size=200`
    ];

    const results = await Promise.allSettled(
      paths.map((path) => this.fetchAdminJson(path, token, resolved.config.baseUrl))
    );
    const bookings = results.flatMap((result) =>
      result.status === 'fulfilled' ? this.unwrapRecords(result.value) : []
    );
    const seen = new Set<string>();
    return bookings.filter((booking) => {
      const key = this.buildRecordKey(booking);
      if (!key) {
        return true;
      }
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  async readActiveExerciseBookings(exerciseId: string, residencyReadDeadline?: number): Promise<Record<string, unknown>[]> {
    const unavailable = () => new ServiceUnavailableException({ code: 'VIVA_ROSTER_UNAVAILABLE' });
    const size = 100;
    const records: Record<string, unknown>[] = [];
    try {
      let read: (path: string) => Promise<unknown>;
      if (residencyReadDeadline !== undefined) {
        read = await this.residencyAdminReader(residencyReadDeadline);
      } else {
        const token = await this.resolveAccessToken();
        if (!token) throw unavailable();
        const { config } = await this.getResolvedSettings();
        read = path => this.fetchAdminJson(path, token, config.baseUrl);
      }
      const path = `/api/v1/exercises/${encodeURIComponent(exerciseId)}/bookings`;
      let expectedTotal: number | undefined;
      let expectedPages: number | undefined;
      // Bound the provider work and refuse partial snapshots.
      for (let page = 0; page < 5; page += 1) {
        const payload = await read(`${path}?showCancelled=false&page=${page}&size=${size}`);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw unavailable();
        const { content, number, totalElements, totalPages } = payload as {
          content?: unknown; number?: unknown; totalElements?: unknown; totalPages?: unknown;
        };
        if (!Array.isArray(content) || content.length > size
          || content.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
          throw unavailable();
        }
        records.push(...content);
        if (number !== page || typeof totalElements !== 'number' || !Number.isSafeInteger(totalElements)
          || totalElements < 0 || typeof totalPages !== 'number' || !Number.isSafeInteger(totalPages)
          || totalPages < 0 || totalPages > 5 || (page > 0 && (totalPages !== expectedPages || totalElements !== expectedTotal))) {
          throw unavailable();
        }
        expectedTotal = totalElements;
        expectedPages = totalPages;
        if (page + 1 >= totalPages) {
          if (records.length !== totalElements) throw unavailable();
          return records;
        }
      }
    } catch {
      throw unavailable();
    }
    throw unavailable();
  }

  async readMechanicsParticipants(exerciseId: string): Promise<TournamentMechanicsParticipant[]> {
    const records = await this.readActiveExerciseBookings(exerciseId);
    const participants = new Map<string, TournamentMechanicsParticipant>();
    const bookingIds = new Set<string>();
    for (const record of records) {
      const status = this.normalizeStatus(this.pickString(record.status) ?? this.pickString(record.state));
      if (record.isCancelled === true || record.isCanceled === true || record.cancelled === true
        || record.canceled === true || record.waitlist === true || record.isWaitlist === true
        || ['CANCELED', 'CANCELLED', 'DELETED', 'REJECTED', 'REFUNDED', 'WAITLIST', 'WAITING_LIST'].includes(status)) continue;
      const client = this.isRecord(record.client) ? record.client : {};
      const clientId = (this.pickString(client.id) ?? this.pickString(record.clientId)
        ?? this.pickString(record.client_id))?.toLowerCase();
      const bookingId = this.pickString(record.id) ?? this.pickString(record.bookingId);
      const rowExerciseId = this.pickString(record.exerciseId)
        ?? (this.isRecord(record.exercise) ? this.pickString(record.exercise.id) : undefined);
      if (!clientId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(clientId)
        || !bookingId || bookingIds.has(bookingId) || (rowExerciseId && rowExerciseId.toLowerCase() !== exerciseId)) {
        throw new ServiceUnavailableException({ code: 'VIVA_ROSTER_UNAVAILABLE' });
      }
      bookingIds.add(bookingId);
      if (participants.has(clientId)) continue;
      const spot = this.pickFiniteNumber(record.spot);
      const transactionStatus = this.normalizeStatus(this.pickString(record.transactionStatus)
        ?? (this.isRecord(record.transactionStatus) ? this.pickString(record.transactionStatus.transactionStatus) : undefined));
      const paymentStatus = this.normalizeStatus(this.pickString(record.paymentStatus)
        ?? this.pickString(record.payment_status) ?? this.pickString(record.paymentState) ?? this.pickString(record.payment_state));
      const paid = ['PAID', 'COMPLETED'].includes(transactionStatus)
        || ['PAID', 'PAYED', 'SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(paymentStatus)
        || [record.paid, record.isPaid, record.paymentReceived, record.payment_received].includes(true);
      participants.set(clientId, {
        id: clientId,
        vivaBookingId: bookingId,
        name: this.extractClientName(client) ?? this.pickString(record.clientName)
          ?? this.pickString(record.client_name) ?? this.extractClientName(record) ?? `Участник №${participants.size + 1}`,
        ...(spot && Number.isSafeInteger(spot) && spot > 0 ? { spot } : {}),
        avatarUrl: this.extractClientAvatarUrl(client) ?? this.extractClientAvatarUrl(record),
        paymentStatus: paid ? 'PAID'
          : ['UNPAID', 'PENDING', 'NEW', 'CREATED', 'WAITING'].includes(paymentStatus) ? 'UNPAID' : undefined
      });
    }
    return [...participants.values()];
  }

  /**
   * LEVEL-D03: the catalogue read is GET-only by construction. The verb is explicit and
   * local to this boundary, so the shared admin JSON reader keeps its accepted behaviour.
   *
   * LEVEL-02 RC-REDIRECT: a redirect is a second, unapproved catalogue request. The page
   * read refuses any 3xx answer instead of following it, so a provider cannot move the
   * catalogue read to another path or to another origin. The Location header is not
   * echoed into the error because it is provider-controlled input.
   */
  private async fetchExerciseTypeCatalogPage(
    pathAndQuery: string,
    token: string,
    baseUrl: string
  ): Promise<unknown> {
    const cleanPath = String(pathAndQuery || '').replace(/^\/+/, '');
    const target = new URL(`/${cleanPath}`, `${baseUrl}/`).toString();
    const response = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: this.buildAbortSignal()
    });

    if (response.status >= 300 && response.status < 400) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_REDIRECT',
        `${pathAndQuery} answered with a ${response.status} redirect`
      );
    }

    if (!response.ok) {
      throw new VivaAdminHttpError(response.status, pathAndQuery);
    }

    // A redirected read must never be mistaken for the requested catalogue page either.
    const deliveredPath = response.url ? new URL(response.url).pathname : '';
    if (deliveredPath && deliveredPath !== new URL(target).pathname) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_REDIRECT',
        `${pathAndQuery} was answered from an unexpected path`
      );
    }

    return response.json().catch(() => null);
  }

  /**
   * LEVEL-D03: the explicit operator refresh is the only caller allowed to obtain the
   * standard Viva admin token (static token, live-process cache, then the configured
   * password grant) before the read. The ordinary catalogue read keeps the strict
   * existing-authorization rule and never issues a credential.
   */
  async listExerciseTypes(
    options: { allowCredentialIssue?: boolean; studioScope?: { studioId: string; organizationId: string } } = {}
  ): Promise<VivaExerciseTypeCatalog> {
    const token = options.allowCredentialIssue === true
      ? await this.resolveAccessToken()
      : await this.resolveExistingAccessToken();
    if (!token) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_AUTH_UNAVAILABLE',
        'the catalogue read has no configured or already valid Viva authorization'
      );
    }
    const resolved = await this.getResolvedSettings();
    const path = VIVA_EXERCISE_TYPE_CATALOG_PATH;
    const startedAt = new Date().toISOString();
    if (options.studioScope) {
      const { studioId, organizationId } = options.studioScope;
      const studio = this.unwrapRecord(await this.fetchExerciseTypeCatalogPage(
        `/api/v1/studios/${encodeURIComponent(studioId)}`, token, resolved.config.baseUrl
      ));
      if (!studio) throw new VivaExerciseTypeCatalogError('VIVA_CATALOG_INVALID', 'studio scope was not returned');
      exactProviderId([studio.id], studioId);
      const organization = providerObject(studio.organization);
      exactProviderId([organization.id], organizationId);
      if (organization.currency !== 'RUB') {
        throw new VivaExerciseTypeCatalogError('VIVA_CATALOG_INVALID', 'studio currency is not RUB');
      }
    }

    const types: VivaExerciseTypeCatalog['types'] = [];
    let firstQuery = '';
    let pages = 0;
    let expectedRecords = 0;
    let expectedPages = 0;

    for (let page = 0; page < VIVA_EXERCISE_TYPE_CATALOG_MAX_PAGES; page += 1) {
      const query = `?page=${page}&size=${VIVA_EXERCISE_TYPE_CATALOG_PAGE_SIZE}`;
      if (page === 0) {
        firstQuery = query;
      }
      const payload = await this.fetchExerciseTypeCatalogPage(
        `${path}${query}`,
        token,
        resolved.config.baseUrl
      );
      pages += 1;
      const parsed = this.parseExerciseTypeCatalogPage(payload, path, page, Boolean(options.studioScope));
      types.push(...parsed.types);
      expectedRecords = Math.max(expectedRecords, parsed.totalElements ?? 0);
      expectedPages = Math.max(expectedPages, parsed.totalPages ?? 0);
      if (parsed.last) {
        break;
      }
      if (page + 1 >= VIVA_EXERCISE_TYPE_CATALOG_MAX_PAGES) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INCOMPLETE',
          `${path} still reports more pages after ${pages} GET pages`
        );
      }
    }

    // A provider that reports more records than it delivered was truncated. It is not
    // a smaller catalogue: the missing rows may carry the ranges the guard depends on.
    if (pages < expectedPages || types.length < expectedRecords) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INCOMPLETE',
        `${path} returned ${pages} pages and ${types.length} records, expected at least ${expectedPages} pages and ${expectedRecords} records`
      );
    }
    if (types.length === 0) {
      throw new VivaExerciseTypeCatalogError('VIVA_CATALOG_EMPTY', `${path} returned no records`);
    }

    return {
      observedAt: options.studioScope ? startedAt : new Date().toISOString(),
      ...(options.studioScope ? { studioScope: { ...options.studioScope } } : {}),
      request: {
        method: 'GET',
        path,
        query: firstQuery,
        pages,
        pageSize: VIVA_EXERCISE_TYPE_CATALOG_PAGE_SIZE
      },
      types: types.sort((left, right) => left.typeId - right.typeId)
    };
  }

  private parseExerciseTypeCatalogPage(
    payload: unknown,
    path: string,
    pageIndex: number,
    includeDirections: boolean
  ): {
    types: VivaExerciseTypeCatalog['types'];
    last: boolean;
    totalElements?: number;
    totalPages?: number;
  } {
    const located = this.findExerciseTypeRecords(payload);
    if (!located) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        `${path} page ${pageIndex} has no records array`
      );
    }
    const { records, meta } = located;
    const types = records.map((record) => this.toExerciseTypeEntry(record, path, pageIndex, includeDirections));

    // LEVEL-02 RC-NESTED-PAGING: the page metadata lives next to the records. Reading
    // only the top level loses last/totalPages/totalElements of a wrapped payload such
    // as {result: {content, last, totalPages, totalElements}}.
    const isPlain = (value: unknown): value is Record<string, unknown> =>
      Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    const sources: Array<Record<string, unknown>> = [];
    if (meta) sources.push(meta);
    if (isPlain(payload) && payload !== meta) sources.push(payload);
    const readCount = (...keys: string[]): number | undefined => {
      for (const source of sources) {
        for (const key of keys) {
          const count = this.readCatalogCount(source[key]);
          if (count !== undefined) return count;
        }
      }
      return undefined;
    };
    const readBoolean = (key: string): boolean | undefined => {
      for (const source of sources) {
        if (typeof source[key] === 'boolean') return source[key] as boolean;
      }
      return undefined;
    };

    const totalElements = readCount('totalElements', 'total');
    const totalPages = readCount('totalPages');
    const pageNumber = readCount('number', 'pageNumber', 'pageIndex', 'page');
    // LEVEL-02 RC-REPEATED-PAGE: a provider that answers with a page other than the one
    // that was requested cannot prove coverage. Two copies of page zero are not two
    // pages, and duplicate records that come from distinct, correctly numbered pages
    // stay legitimate.
    if (pageNumber !== undefined && pageNumber !== pageIndex) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INCOMPLETE',
        `${path} answered page ${pageNumber} for the requested page ${pageIndex}`
      );
    }

    let last = readBoolean('last');
    if (totalPages !== undefined) {
      const finalPage = pageIndex + 1 >= totalPages;
      if (last !== undefined && last !== finalPage) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INCOMPLETE',
          `${path} page ${pageIndex} has conflicting pagination metadata`
        );
      }
      last = finalPage;
    }
    if (last === undefined) {
      // No pagination metadata: a short or empty page ends the catalogue, a full page
      // means another GET is required before the catalogue can be called complete.
      last = records.length === 0 || records.length < VIVA_EXERCISE_TYPE_CATALOG_PAGE_SIZE;
    }
    return { types, last, totalElements, totalPages };
  }

  /**
   * LEVEL-02 RC-NESTED-PAGING: a page is a records array *and* the object that carries
   * it. Returning the array alone loses the sibling pagination metadata of a wrapped
   * payload, which is how a truncated multi-page catalogue used to look complete.
   */
  private findExerciseTypeRecords(
    payload: unknown
  ): { records: unknown[]; meta: Record<string, unknown> | null } | null {
    if (Array.isArray(payload)) {
      return { records: payload, meta: null };
    }
    if (!this.isRecord(payload)) {
      return null;
    }
    const recordKeys = ['content', 'items', 'results', 'records', 'list', 'types'];
    for (const key of recordKeys) {
      const value = payload[key];
      if (Array.isArray(value)) {
        return { records: value, meta: payload };
      }
    }
    for (const key of ['data', 'result', 'page']) {
      const value = payload[key];
      if (Array.isArray(value)) {
        return { records: value, meta: payload };
      }
      if (!this.isRecord(value)) {
        continue;
      }
      for (const nestedKey of recordKeys) {
        const nested = value[nestedKey];
        if (Array.isArray(nested)) {
          return { records: nested, meta: value };
        }
      }
    }
    return null;
  }

  private toExerciseTypeEntry(
    record: unknown,
    path: string,
    pageIndex: number,
    includeDirections: boolean
  ): VivaExerciseTypeCatalog['types'][number] {
    if (!this.isRecord(record)) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        `${path} page ${pageIndex} contains a non-object type record`
      );
    }
    const typeId = this.pickExerciseTypeId(record);
    const name = this.pickString(record.name);
    if (typeId === undefined || !name) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        `${path} page ${pageIndex} contains a type without a usable id/name`
      );
    }
    // LEVEL-02 RC-DIRECTION-COUNT: the raw provider shape counts directions, the CUP
    // shape carries the already normalised count. Dropping the normalised field turns a
    // known direction count into zero and silently changes the stored metadata.
    //
    // Direction identity is scoped by category: Viva reuses the same direction id in
    // different categories (for example 2617 in 839 and 840), so only the pair
    // (typeId, directionId) identifies a direction.
    const parsedDirections = this.parseExerciseDirections(record, path, pageIndex);
    // A studio-scoped price decision needs explicit, unique provider identities.
    // The unscoped LEVEL reader still accepts normalised and partial metadata.
    const verifiedDirections = !includeDirections || (record.deleted === false && Array.isArray(record.directions)
      && record.directions.length === parsedDirections.directionCount
      && record.directions.every(value => this.isRecord(value) && Number.isSafeInteger(value.id)
        && (value.id as number) > 0 && typeof value.deleted === 'boolean'));
    return {
      typeId,
      name,
      format: (this.pickString(record.format) ?? 'UNKNOWN').toUpperCase(),
      deleted: record.deleted === true,
      showToUser: record.showToUser !== false,
      directionCount: parsedDirections.directionCount,
      ...(verifiedDirections && parsedDirections.directions ? { directions: parsedDirections.directions } : {})
    };
  }

  private parseExerciseDirections(
    record: Record<string, unknown>,
    path: string,
    pageIndex: number
  ): {
    directions?: VivaExerciseTypeCatalog['types'][number]['directions'];
    directionCount: number;
  } {
    const raw = record.directions;
    const reportedCount = this.readCatalogCount(record.directionCount);
    if (raw === undefined || raw === null) {
      // Old/partial provider shapes stay distinguishable from a real empty list.
      return { directionCount: reportedCount ?? 0 };
    }
    if (!Array.isArray(raw)) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INVALID',
        `${path} page ${pageIndex} has a non-array directions field`
      );
    }
    const byId = new Map<number, NonNullable<VivaExerciseTypeCatalog['types'][number]['directions']>[number]>();
    for (const entry of raw) {
      if (!this.isRecord(entry)) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INVALID',
          `${path} page ${pageIndex} contains a non-object direction record`
        );
      }
      const numeric = this.pickFiniteNumber(entry.id ?? entry.directionId);
      if (numeric === undefined || !Number.isInteger(numeric) || numeric <= 0) {
        throw new VivaExerciseTypeCatalogError(
          'VIVA_CATALOG_INVALID',
          `${path} page ${pageIndex} contains a direction without a usable id`
        );
      }
      const directionId = Math.trunc(numeric);
      const name = this.pickString(entry.name) ?? `Направление Viva #${directionId}`;
      byId.set(directionId, {
        directionId,
        name,
        deleted: entry.deleted === true
      });
    }
    const directions = Array.from(byId.values()).sort(
      (left, right) => left.directionId - right.directionId
    );
    // A provider that reports more directions than it delivered was truncated. It is
    // not a smaller list: an omitted direction would become silently unrestricted.
    if (reportedCount !== undefined && reportedCount > directions.length) {
      throw new VivaExerciseTypeCatalogError(
        'VIVA_CATALOG_INCOMPLETE',
        `${path} page ${pageIndex} reported ${reportedCount} directions but delivered ${directions.length}`
      );
    }
    return { directions, directionCount: directions.length };
  }

  /**
   * Viva returns `id`; the CUP shape is `typeId`. Accepting only one of them is what
   * made the adapter and the standalone reader disagree about the catalogue.
   */
  private pickExerciseTypeId(record: Record<string, unknown>): number | undefined {
    const numeric = this.pickFiniteNumber(record.id ?? record.typeId);
    if (numeric === undefined || !Number.isInteger(numeric) || numeric <= 0) {
      return undefined;
    }
    return numeric;
  }

  private readCatalogCount(value: unknown): number | undefined {
    const numeric = this.pickFiniteNumber(value);
    if (numeric === undefined || !Number.isInteger(numeric) || numeric < 0) {
      return undefined;
    }
    return numeric;
  }

  #scheduleStation: MirrorStation = 'Zavidovo';

  // The Home mirror reads only the anonymous public calendars. Never attach
  // a viewer or administrator credential, or switch to an admin catalogue on error.
  async homeScheduleExercises(date: string, signal: AbortSignal, region: 'default' | 'spb' | 'Lyubertsy' | 'Zavidovo'): Promise<unknown> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('VIVA_SCHEDULE_QUERY');
    const url = new URL('https://api.vivacrm.ru/end-user/api/v1/iSkq6G/exercises');
    url.searchParams.set('date', date);
    if (region === 'spb') url.searchParams.set('city', 'Санкт-Петербург');
    if (region === 'Lyubertsy' || region === 'Zavidovo')
      url.searchParams.set('studioId', mirrorStations[region].studio);
    const response = await fetch(url, { method: 'GET', signal, redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': SCHEDULE_USER_AGENT }
    });
    if (response.ok && (response.status !== 200 || response.headers.has('content-range'))) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('SCHEDULE_INCOMPLETE');
    }
    const payload = await this.schedulePayload(response);
    if (region === 'Lyubertsy' || region === 'Zavidovo') {
      if (!Array.isArray(payload) || payload.some(row => row?.studio?.id !== mirrorStations[region].studio))
        throw new Error('SCHEDULE_STUDIO');
    }
    return payload;
  }

  // The reader is scoped to the existing Viva admin connection. Never hand a credential to a caller.
  async scheduleExercisesReader(signal: AbortSignal, publicOnly = false) {
    const origin = 'https://api.vivacrm.ru';
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': SCHEDULE_USER_AGENT };
    if (!publicOnly) {
      const { config } = await this.getResolvedSettings();
      if (config.baseUrl !== origin) throw new Error('VIVA_SCHEDULE_ORIGIN');
      headers.Authorization = 'Bearer ' + await this.requireAccessToken();
    }
    return async (date: string, page: number): Promise<unknown> => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(page) || page < 0 || page >= 5) {
        throw new Error('VIVA_SCHEDULE_QUERY');
      }
      const path = publicOnly ? '/end-user/api/v1/iSkq6G/exercises' : '/api/v1/exercises';
      const url = new URL(path, origin);
      url.search = new URLSearchParams({
        date, studioId: mirrorStations[this.#scheduleStation].studio, page: String(page), size: '1000',
        ...(!publicOnly ? { includeCanceled: 'true', includeCompleted: 'true' } : {})
      }).toString();
      const response = await fetch(url, {
        method: 'GET', signal, redirect: 'error', headers
      }).catch(() => { throw Object.assign(new Error('VIVA_SCHEDULE_NETWORK'), { status: 503 }); });
      return this.schedulePayload(response);
    };
  }

  async scheduleBreaks(dateFrom: string, dateTo: string, signal: AbortSignal, includeCanceled = false): Promise<unknown> {
    if (![dateFrom, dateTo].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) ||
        Date.parse(dateTo) - Date.parse(dateFrom) !== 86400000) throw new Error('VIVA_SCHEDULE_QUERY');
    const { config } = await this.getResolvedSettings();
    if (config.baseUrl !== 'https://api.vivacrm.ru') throw new Error('VIVA_SCHEDULE_ORIGIN');
    const url = new URL('/api/v1/breaks', config.baseUrl);
    url.search = new URLSearchParams({ studioId: mirrorStations[this.#scheduleStation].studio, dateFrom, dateTo, includeCanceled: includeCanceled ? 'true' : 'false' }).toString();
    const response = await fetch(url, {
      method: 'GET', signal, redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': SCHEDULE_USER_AGENT,
        Authorization: 'Bearer ' + await this.requireAccessToken() }
    }).catch(() => { throw Object.assign(new Error('VIVA_SCHEDULE_NETWORK'), { status: 503 }); });
    return this.schedulePayload(response);
  }

  // Standalone workers only. No caller-supplied URL, method, customer,
  // raw payload or authorization header. Never retry a write inside the adapter.
  static zavidovoBreakWorker(mode:'ZAVIDOVO_MIRROR') {
    if (mode!=='ZAVIDOVO_MIRROR') throw Error('VIVA_BREAK_DISABLED');
    return new VivaAdminService().#breakWorker('Zavidovo');
  }

  static lyubertsyBreakWorker(mode:'LYUBERTSY_MIRROR') {
    if (mode!=='LYUBERTSY_MIRROR') throw Error('VIVA_BREAK_DISABLED');
    return new VivaAdminService().#dedicatedWorker('Lyubertsy');
  }

  static piterBreakWorker(mode:'PITER_MIRROR') {
    if (mode!=='PITER_MIRROR') throw Error('VIVA_BREAK_DISABLED');
    return new VivaAdminService().#dedicatedWorker('Piter');
  }

  #dedicatedWorker<T extends 'Lyubertsy'|'Piter'>(station:T) {
    const connection=this;
    connection.#scheduleStation=station;
    return Object.freeze({
      ...connection.#breakWorker(station),
      scheduleExercisesReader:connection.scheduleExercisesReader.bind(connection),
      scheduleRentalTimes:connection.scheduleRentalTimes.bind(connection)
    });
  }

  #breakWorker<T extends MirrorStation>(station:T) {
    if (station!==this.#scheduleStation) throw Error('VIVA_BREAK_DISABLED');
    const connection=this;
    return Object.freeze({
      station,
      init:()=>connection.onModuleInit(),
      close:()=>connection.onModuleDestroy(),
      scheduleBreaks:connection.scheduleBreaks.bind(connection),
      commitScheduleBreak:connection.#commitScheduleBreak.bind(connection)
    });
  }

  async #commitScheduleBreak(change: BreakChange, evidence: Parameters<typeof prepareBreak>[2],
    attempt: string, signal: AbortSignal, markSent: () => void): Promise<string> {
    const { config } = await this.getResolvedSettings();
    if (config.baseUrl!=='https://api.vivacrm.ru' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(attempt)) throw Error('VIVA_BREAK_SCOPE');
    const authorization = 'Bearer ' + await this.requireAccessToken();
    const { prepareBreak } = await import('../../scheduling/viva-break-command');
    const prepared=prepareBreak(change,Date.now(),evidence,this.#scheduleStation);
    if (prepared.state!=='PREVIEW' || signal.aborted) throw Error('VIVA_BREAK_REVIEW');
    const {method,path}=prepared.draft;
    const body=prepared.draft.method==='DELETE' ? undefined : JSON.stringify(prepared.draft.body);
    const expected=evidence.state==='ACKNOWLEDGED' ? evidence.id : undefined;
    markSent();
    signal.throwIfAborted();
    const response=await fetch('https://api.vivacrm.ru'+path,{
      method,signal,redirect:'error',body,
      headers:{Accept:'application/json','Content-Type':'application/json','User-Agent':SCHEDULE_USER_AGENT,
        Authorization:authorization,'X-Correlation-ID':attempt,'Idempotency-Key':attempt}
    }).catch(()=>{throw Error('VIVA_BREAK_UNKNOWN');});
    if (method==='DELETE' && expected && response.status===204) return expected;
    // The production API answers a successful break deletion with 200 {},
    // not 204. The caller confirms the same id by a fresh read before SYNCED.
    if (method==='DELETE' && expected && response.status===200 &&
        response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      await response.body?.cancel().catch(()=>undefined);
      return expected;
    }
    if (response.status!==200 && !(method==='POST' && response.status===201)) {
      await response.body?.cancel().catch(()=>undefined);
      throw Object.assign(Error('VIVA_BREAK_UNKNOWN'),{status:response.status});
    }
    const result=await this.schedulePayload(response);
    const row=Array.isArray(result) && result.length===1 ? result[0] : result;
    if (!row || typeof row!=='object' || Array.isArray(row) || typeof row.id!=='string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.id) ||
        (expected && row.id!==expected) || (row.studioId!=null && row.studioId!==mirrorStations[this.#scheduleStation].studio) ||
        (row.canceled!=null && row.canceled!==(method==='DELETE')) ||
        (prepared.draft.method!=='DELETE' && ((row.roomId!=null && row.roomId!==prepared.draft.body[0].roomId) ||
          (row.comment!=null && row.comment!==prepared.draft.body[0].comment)))) throw Error('VIVA_BREAK_UNKNOWN');
    return row.id;
  }

  // Same read-only timeslot search as LK1. Never attach the staff bearer to the widget.
  async scheduleRentalTimes(date: string, format: keyof typeof ZAVIDOVO_RENTALS, signal: AbortSignal) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (format !== 'panoramic' && format !== 'single')) {
      throw new Error('VIVA_SCHEDULE_QUERY');
    }
    const rental = mirrorStations[this.#scheduleStation].rentals[format];
    if (!rental) throw new Error('VIVA_SCHEDULE_QUERY');
    const url = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/products/master-services/' + mirrorStations[this.#scheduleStation].master + '/timeslots';
    const response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': SCHEDULE_USER_AGENT },
      body: JSON.stringify({ date, trainers: { type: 'NO_TRAINER' }, roomFormat: 'FULL_ROOM',
        subServiceIds: [rental] })
    }).catch(() => { throw Object.assign(new Error('VIVA_SCHEDULE_NETWORK'), { status: 503 }); });
    return this.schedulePayload(response);
  }

  private async schedulePayload(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json') || !reader) {
      await reader?.cancel().catch(() => undefined);
      const after = response.headers.get('retry-after')?.trim() ?? '';
      const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
      const retryAfterMs = Number.isFinite(delay) && delay > 0 ? Math.min(delay, 86400000) : undefined;
      throw Object.assign(new Error('VIVA_SCHEDULE_READ'), {
        status: response.ok ? 502 : response.status || 503, retryAfterMs
      });
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        length += part.value.length;
        if (length > 8 * 1024 * 1024) throw new Error('VIVA_SCHEDULE_SIZE');
        chunks.push(part.value);
      }
    } catch {
      throw Object.assign(new Error('VIVA_SCHEDULE_PAYLOAD'), { status: 502 });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async getExerciseStatus(
    exerciseId?: string,
    options?: { scheduleRead?: boolean }
  ): Promise<VivaExerciseStatusSnapshot | null> {
    const normalizedExerciseId = this.normalizeOptional(exerciseId);
    if (!normalizedExerciseId) {
      return null;
    }

    const token = await this.resolveAccessToken();
    if (!token) {
      return null;
    }

    const resolved = await this.getResolvedSettings();
    const encodedExerciseId = encodeURIComponent(normalizedExerciseId);
    const paths = [
      `/api/v1/exercises/${encodedExerciseId}`,
      `/api/v1/group-exercises/${encodedExerciseId}`
    ];
    const scheduleSignal = options?.scheduleRead
      ? this.buildAbortSignal(Math.min(2500, this.requestTimeoutMs))
      : undefined;

    for (const path of paths) {
      try {
        if (scheduleSignal?.aborted) break;
        const payload = await this.fetchAdminJson(path, token, resolved.config.baseUrl, scheduleSignal);
        const record = this.unwrapRecord(payload);
        if (!record) {
          continue;
        }
        if (options?.scheduleRead
          && this.pickString(record.id)?.toLowerCase() !== normalizedExerciseId.toLowerCase()) {
          continue;
        }
        const rawStatus =
          this.pickString(record.status) ??
          this.pickString(record.state) ??
          this.pickString(record.bookingStatus) ??
          this.pickString(record.booking_status);
        const studio = this.isRecord(record.studio) ? record.studio : undefined;
        const room = this.isRecord(record.room) ? record.room : undefined;
        return {
          id: normalizedExerciseId,
          rawStatus,
          canceled: this.resolveExerciseCanceledFlag(record, rawStatus),
          timeFrom: this.pickString(record.timeFrom) ?? this.pickString(record.startsAt),
          timeTo: this.pickString(record.timeTo) ?? this.pickString(record.endsAt),
          ...(options?.scheduleRead ? {
            participantsCount: this.pickFiniteNumber(record.clientsCount),
            maxPlayers: this.pickFiniteNumber(record.maxClientsCount),
            studioId: this.pickString(studio?.id) ?? this.pickString(record.studioId),
            studioName: this.pickString(studio?.name),
            courtName: this.pickString(room?.name) ?? this.pickString(record.courtName)
          } : {})
        };
      } catch {
        continue;
      }
    }

    return null;
  }

  async readResidencySubscriptionEvidence(input: ResidencyEvidenceReadInput) {
    return this.readResidencyEvidence(input, 'sync');
  }

  async readResidencyQuoteEvidence(input: ResidencyEvidenceReadInput) {
    return this.readResidencyEvidence(input, 'quote');
  }

  private assertResidencyReadEnabled(purpose: 'sync' | 'quote'): void {
    if (purpose === 'quote') {
      if (!['true', '1', 'yes'].includes(String(process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED ?? '').trim().toLowerCase())) {
        throw new ServiceUnavailableException({ code: 'RESIDENCY_QUOTE_CONTEXT_DISABLED' });
      }
    } else if (!['true', '1', 'yes'].includes(String(process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED ?? '').toLowerCase())) {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE' });
    }
  }

  // The invoice journal is authoritative only on the same configured MongoDB deployment.
  private async paidResidencyPromo(tx: Record<string, unknown>, clientId: string, deadline: number) {
    if (tx.status !== 'PAID' || (tx.deposit != null && tx.deposit !== 0) || typeof tx.toPay !== 'number' || !(tx.toPay > 0 && tx.toPay < PAID_RESIDENCY_ORDER_AMOUNT_MINOR)) return;
    exactProviderId(residencyClientAliases(tx), clientId);
    const id = exactProviderId([tx.id, tx.uuid, tx.transactionId, tx.transactionUuid]);
    const journal = this.requireDb().client.db('games').collection<InvoiceJournal>('lk_storefront_invoice_v1');
    return residencyPromoAmount(journal, clientId, id, tx.toPay, deadline);
  }

  async verifiedResidencyPromos(payments: { clientId: string; transactionId: string; amount: number }[], deadline: number) {
    const journal = this.requireDb().client.db('games').collection<InvoiceJournal>('lk_storefront_invoice_v1');
    return confirmedResidencyPromos(journal, payments, deadline);
  }

  /** GET-only, exact owned-client coverage. Never exports an admin token or unrelated subscriptions. */
  private async readResidencyEvidence(input: ResidencyEvidenceReadInput, purpose: 'sync' | 'quote'): Promise<{
    subscription: Record<string, unknown>; transaction: Record<string, unknown>;
    instanceObservedAt: string; productObservedAt: string; productEvidenceRef: string; promoAmount?: number;
  }> {
    this.assertResidencyReadEnabled(purpose);
    const id = (v: string) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(v);
    const fail = (): never => { throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE' }); };
    if (![input.clientId, input.clientSubscriptionId, input.studioId].every(id)) return fail();
    const deadline = Math.min(Date.now() + 8000, input.deadline ?? Infinity);
    const read = await this.residencyAdminReader(deadline, purpose);
    const productId = RESIDENCY_PRODUCT_ID;
    const productQuery = new URLSearchParams({ clientId: input.clientId, studioId: input.studioId });
    const productStartedAt = new Date().toISOString();
    const productRead = read(`/api/v1/products/subscriptions/${productId}?${productQuery}`);
    const instancesRead = async () => {
      const startedAt = new Date().toISOString();
      const subscriptions = await this.residencyOwnedSubscriptions(read, input.clientId);
      const subscription = subscriptions.get(input.clientSubscriptionId);
      if (!subscription) return fail();
      if (input.requireUniqueTransaction) {
        const transactionId = exactProviderId(residencyTransactionAliases(subscription));
        if (this.residencyTransactionMatches(subscriptions, transactionId).length !== 1) return fail();
      }
      return { subscription, startedAt };
    };
    // Settle both reads even when one fails; no orphaned requests or unhandled rejection.
    const [productResult, instancesResult] = await Promise.allSettled([productRead, instancesRead()]);
    if (productResult.status !== 'fulfilled' || instancesResult.status !== 'fulfilled') return fail();
    const product = productResult.value, { subscription, startedAt } = instancesResult.value;
    if (product.id !== productId || product.productType !== 'SUBSCRIPTION' || product.validityDays !== 30
      || product.hasStudioLimitation !== false || !Array.isArray(product.availableStudios)
      || product.availableStudios.length !== 0) return fail();
    const transactionId = exactProviderId(residencyTransactionAliases(subscription));
    const transaction = await read(`/api/v1/transactions/${encodeURIComponent(transactionId)}`).catch(() => fail());
    const productEvidenceRef = 'evidence:residency-product:' + createHash('sha256')
      .update(JSON.stringify({ productId, validityDays: 30, allStations: true,
        studioId: input.studioId, observedAt: productStartedAt, raw: product })).digest('hex');
    const promoAmount = input.requireUniqueTransaction
      ? await this.paidResidencyPromo(transaction, input.clientId, deadline) : undefined;
    return { subscription, transaction, ...(promoAmount ? { promoAmount } : {}), instanceObservedAt: startedAt,
      productObservedAt: productStartedAt, productEvidenceRef };
  }

  /** The existing Viva admin transaction list, including open transactions on every scan. */
  async scanResidencyTransactions(expectedStudios: number, studioId: string, deadline: number, signal?: AbortSignal,
    includeSettlement = false): Promise<ResidencyPaymentReference[]> {
    const get = await this.residencyAdminReader(deadline, 'sync', true, signal);
    const transient = (error: unknown) => error instanceof ServiceUnavailableException
      && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_SCAN_TRANSIENT';
    // Retry just the failed GET once. Never replay a mutation or accept incomplete pages.
    const read: ResidencyAdminReader = async path => {
      try { return await get(path); }
      catch (error) {
        if (signal?.aborted || !transient(error) || deadline - Date.now() < 1500) throw error;
        await new Promise(resolve => setTimeout(resolve, 300));
        return get(path);
      }
    };
    const studios = await this.residencyPages(read, '/api/v1/studios', {}, 100, 100,
      row => exactProviderId([row.id]));
    if (studios.size !== expectedStudios || !studios.has(studioId)) residencyFailure('STUDIO_SCOPE');
    // Two GET streams share the next studio. Never block a free slot on a slow sibling.
    // Keep pagination sequential and restore source order regardless of completion order.
    const ids = [...studios.keys()];
    const transactions = new Map<string, { clientId: string; status: string; listed?: ResidencyPaymentReference['listed'] }>();
    const orderedIds: string[][] = [];
    let next = 0;
    let failed = false;
    const consume = async () => {
      try {
        while (!failed && next < ids.length) {
          signal?.throwIfAborted();
          const index = next++;
          const page = await this.residencyPages(read, '/api/v1/transactions',
            { studioId: ids[index], productIds: RESIDENCY_PRODUCT_ID, sort: 'createDate,DESC' }, 100, 100,
            row => exactProviderId([row.id, row.uuid, row.transactionId]));
          orderedIds[index] = [...page.keys()];
          for (const [transactionId, row] of page) {
            if (!Array.isArray(row.products) || !row.products.some(value => {
              const line = providerObject(value);
              return [line.id, line.uuid, line.productId, line.product?.id].includes(RESIDENCY_PRODUCT_ID);
            })) residencyFailure('PRODUCT_FILTER_MISMATCH');
            const entry = { clientId: exactProviderId(residencyClientAliases(row)),
              status: exactProviderId([row.status, row.state, row.paymentStatus]),
              listed: includeSettlement ? listedResidencyPayment(row, Date.now()) : undefined };
            const previous = transactions.get(transactionId);
            if (previous && (previous.clientId !== entry.clientId || previous.status !== entry.status)) {
              residencyFailure('TRANSACTION_LIST_DRIFT');
            }
            // Multiple studios may list the same purchase. Never choose between conflicting receipts.
            if (previous && JSON.stringify(previous.listed) !== JSON.stringify(entry.listed)) entry.listed = undefined;
            transactions.set(transactionId, entry);
          }
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    // Drain both streams. A transient failure must never mask a permanent one.
    const results = await Promise.allSettled([consume(), consume()]);
    for (const result of results) {
      if (result.status === 'rejected' && !transient(result.reason)) throw result.reason;
    }
    if (failed) residencyFailure('SCAN_TRANSIENT');
    signal?.throwIfAborted();
    return [...new Set(orderedIds.flat())].flatMap(transactionId => {
      const row = transactions.get(transactionId)!;
      return ['PAID', 'COMPLETED'].includes(row.status) ? [{ transactionId, clientId: row.clientId,
        ...(row.listed && { listed: row.listed }) }] : [];
    });
  }

  async readResidencyPaymentCandidate(input: { clientId: string; transactionId: string }, deadline: number,
    includeFree = false, signal?: AbortSignal) {
    const read = await this.residencyAdminReader(Math.min(deadline, Date.now() + 8000), 'sync', false, signal);
    const transaction = await read(`/api/v1/transactions/${encodeURIComponent(input.transactionId)}`);
    const tx = providerObject(transaction);
    exactProviderId([tx.id, tx.uuid, tx.transactionId], input.transactionId);
    exactProviderId(residencyClientAliases(tx), input.clientId);
    const candidate = await this.residencyCandidateFromTransaction(input, tx, read, deadline, includeFree);
    return candidate && hasConfirmedResidencyCard(tx) ? { ...candidate, standardCard: true as const } : candidate;
  }

  // The durable checkout queue holds a scoped owner digest, never the buyer's credentials or profile.
  async readWatchedResidencyPayment(transactionId: string, matchesOwner: (id: string) => boolean, deadline: number) {
    const read = await this.residencyAdminReader(Math.min(deadline, Date.now() + 8000));
    const tx = providerObject(await read('/api/v1/transactions/' + encodeURIComponent(transactionId)));
    exactProviderId([tx.id, tx.uuid, tx.transactionId, tx.transactionUuid], transactionId);
    const clientId = exactProviderId(residencyClientAliases(tx));
    if (!matchesOwner(clientId)) residencyFailure('PROVIDER_IDENTITY');
    // Reuse the same provider response for the checkout receipt. A grant alone
    // cannot settle an ambiguous invoice or a second link to this purchase.
    let receiptPaid = false;
    const candidate = await this.residencyCandidateFromTransaction(
      { clientId, transactionId }, tx, read, deadline, false, owned => {
        receiptPaid = evaluate({
          input: { version: 1, offer: 'residency', transactionId, resume: false },
          actor: identify(tx), transaction: tx, rights: this.checkoutRights(owned, transactionId)
        })?.state === 'paid';
      });
    return { clientId, candidate, receiptPaid };
  }

  private async residencyCandidateFromTransaction(input: { clientId: string; transactionId: string },
    tx: ReturnType<typeof providerObject>, read: ResidencyAdminReader, deadline: number, includeFree: boolean,
    observe?: (owned: Map<string, Record<string, unknown>>) => void) {
    const promoAmount = await this.paidResidencyPromo(tx, input.clientId, deadline);
    const payment = validateResidencyPublicPayment(tx, Date.now(), promoAmount);
    if (!payment && !(includeFree && confirmedFreeResidency(tx, Date.now()))) return null;
    const subscriptions = await this.residencyOwnedSubscriptions(read, input.clientId);
    observe?.(subscriptions);
    const matches = this.residencyTransactionMatches(subscriptions, input.transactionId);
    if (matches.length > 1) residencyFailure('PAYMENT_INSTANCE_AMBIGUOUS');
    const match = matches[0];
    if (!payment) return { freeIssue: true as const, clientSubscriptionId: match?.[0] ?? null };
    if (!match) return { ...payment, clientSubscriptionId: null, eligible: false, reversed: false };
    const [clientSubscriptionId, subscription] = match;
    const facts = normalizeResidencyProviderFacts({ providerClientId: input.clientId, clientSubscriptionId,
      subscription, transaction: tx, observedAt: new Date().toISOString() });
    return { ...payment, clientSubscriptionId, eligible: facts.eligible,
      ...(facts.providerStatus === 'EXPIRED' && facts.denialReason === 'NOT_ACTIVE'
        ? { expiredDigest: facts.sourceDigest } : {}),
      reversed: ['CANCELLED', 'REFUND_OR_PENDING_REFUND'].includes(facts.denialReason ?? '')
        || ['REFUNDED'].includes(facts.providerStatus) };
  }

  private residencyTransactionMatches(subscriptions: Map<string, Record<string, unknown>>, transactionId: string) {
    return [...subscriptions].filter(([, row]) => {
      const links = residencyTransactionAliases(row).filter(value => value != null);
      return links.includes(transactionId) && exactProviderId(links) === transactionId;
    });
  }

  /** Read the catalogue or a non-issuing Viva promo preview with the buyer's token. */
  async storefrontQuote(auth: string, phone: string, productId: string, promoCode?: string) {
    const base = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/';
    const url = base + (promoCode ? 'transactions/preview' : 'products/subscriptions/' + productId);
    const response = await fetch(url, {
      method: promoCode ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5500),
      headers: { 'User-Agent': STOREFRONT_USER_AGENT, Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(promoCode
        ? {
            body: JSON.stringify({
              clientPhone: '+' + phone,
              paymentMethod: 'WIDGET',
              promoCode,
              products: [{ id: productId, type: 'SUBSCRIPTION', count: 1 }],
              count: 1,
              id: productId,
              type: 'SUBSCRIPTION',
            }),
          }
        : {}),
    });
    if (response.status === 429 || response.status >= 500)
      throw Object.assign(new Error('STOREFRONT_QUOTE_UNAVAILABLE'), { status: response.status });
    if (response.status !== 200 || response.url !== url) return null;
    const raw = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const minor = (...keys: string[]) => {
      const values = keys.map((k) => raw[k]).filter((x) => x !== undefined);
      return typeof values[0] === 'number' &&
        Number.isSafeInteger(values[0]) &&
        values[0] >= 0 &&
        values.every((x) => x === values[0])
        ? values[0]
        : null;
    };
    if (promoCode) {
      const sum = minor('sumKopecks', 'sumMinor', 'sum'),
        discount = minor('discountKopecks', 'discountMinor', 'discount');
      const amount = minor('toPayKopecks', 'toPayMinor', 'toPay');
      if (
        !sum ||
        !discount ||
        amount == null ||
        sum !== discount + amount ||
        (raw.productId != null && raw.productId !== productId) ||
        (raw.promoCode != null && raw.promoCode !== promoCode)
      )
        return null;
      return { productId, sum, discount, amount, at: Date.now() };
    }
    const sum = minor('cost'),
      amount = raw.discountPrice == null ? sum : minor('discountPrice');
    if (
      raw.id !== productId ||
      raw.onlyInternalSale === true ||
      raw.showToUser === false ||
      (raw.productType != null && raw.productType !== 'SUBSCRIPTION') ||
      !sum ||
      !amount ||
      amount > sum
    )
      return null;
    return { productId, sum, amount, discount: sum - amount, at: Date.now() };
  }

  /** One widget request under the buyer's own token. No admin credential, fallback or retry. */
  async createStorefrontWidget(
    auth: string,
    phone: string,
    productId: string,
    returnUrl: string,
    promoCode?: string
  ) {
    const url = 'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/transactions';
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': STOREFRONT_USER_AGENT, Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        clientPhone: '+' + phone,
        paymentMethod: 'WIDGET',
        ...(promoCode ? { promoCode } : {}),
        products: [{ id: productId, type: 'SUBSCRIPTION', count: 1 }],
        id: productId,
        count: 1,
        type: 'SUBSCRIPTION',
        baseRedirectUrl: returnUrl,
        redirectUrl: returnUrl,
        failUrl: returnUrl,
        failRedirectUrl: returnUrl,
        failureRedirectUrl: returnUrl,
        returnUrl,
        successRedirectUrl: returnUrl,
        successUrl: returnUrl,
      }),
    });
    if (response.status === 429 || response.status >= 500)
      throw Object.assign(new Error('STOREFRONT_WIDGET_UNAVAILABLE'), { status: response.status });
    if (response.url !== url || ![200, 201].includes(response.status)) return null;
    return (await response.json()) as { id?: unknown; transactionId?: unknown; uuid?: unknown };
  }

  /** Complete client-scoped evidence for a missing browser reference. Never infer a payable ID. */
  async residencyInvoiceHistory(clientId: string, deadline: number) {
    const read = await this.residencyAdminReader(deadline);
    const transactions = await this.residencyPages(read, '/api/v1/clients/' + encodeURIComponent(clientId) + '/transactions',
      { sort: 'createDate,desc' }, 100, 25, row => exactProviderId([row.id, row.uuid, row.transactionId, row.transactionUuid]));
    const rights = await this.residencyOwnedSubscriptions(read, clientId);
    return { transactions, rights };
  }

  async checkoutEvidence(id: string, deadline: number, actorId?: string) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) residencyFailure('TRANSACTION_ID');
    const read = await this.residencyAdminReader(deadline);
    const transaction = await read('/api/v1/transactions/' + id);
    exactProviderId([transaction.id, transaction.uuid, transaction.transactionId, transaction.transactionUuid], id);
    const clientId = exactProviderId(residencyClientAliases(transaction));
    if (transaction.id !== id || actorId && clientId !== actorId) residencyFailure('IDENTITY');
    const owned = await this.residencyOwnedSubscriptions(read, clientId);
    return { transaction, rights: this.checkoutRights(owned, id) };
  }

  private checkoutRights(owned: Map<string, Record<string, unknown>>, id: string) {
    return [...owned.values()].filter(r => [...residencyTransactionAliases(r), r.purchaseTransactionId].includes(id));
  }

  async recentCheckoutIds(from: number, deadline: number, products: string[]) {
    const read = await this.residencyAdminReader(deadline);
    const studios = await this.residencyPages(read, '/api/v1/studios', {}, 100, 10, r => exactProviderId([r.id]));
    if (studios.size !== Number(process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS)) residencyFailure('STUDIO_SCOPE');
    const msk = (t: number) => new Date(t + 10800000).toISOString().slice(0, 19);
    const found = new Map<string,string>();
    for (const studioId of studios.keys()) {
      const rows = await this.residencyPages(read, '/api/v1/transactions',
        { studioId, dateFrom: msk(from), dateTo: msk(Date.now()+60000), sort:'createDate,DESC' }, 100, 30,
        r => exactProviderId([r.id]));
      for (const [id, row] of rows) {
        if (!Array.isArray(row.products) || row.products.length !== 1) continue;
        const product = providerObject(row.products[0]).id;
        if (typeof product === 'string' && products.includes(product) && ['WIDGET','SMS','CARD'].includes(String(row.paymentMethod))) found.set(id,product);
      }
    }
    return found;
  }

  private residencyOwnedSubscriptions(read: ResidencyAdminReader, clientId: string) {
    return this.residencyPages(read, `/api/v1/clients/${encodeURIComponent(clientId)}/subscriptions`,
      { includeFinished: 'true' }, 200, 25, row => exactProviderId([row.subscriptionId, row.clientSubscriptionId, row.id, row.uuid]));
  }

  private async residencyPages(read: ResidencyAdminReader, path: string, query: Record<string, string>,
    size: number, maxPages: number, identify: (row: Record<string, unknown>) => string) {
    const rows = new Map<string, Record<string, unknown>>();
    let total: unknown, pages: unknown;
    for (let page = 0; page < maxPages; page += 1) {
      const payload = await read(`${path}?${new URLSearchParams({ ...query, size: String(size), page: String(page) })}`);
      if (page === 0) { total = payload.totalElements; pages = payload.totalPages; }
      if (!Array.isArray(payload.content) || payload.content.length > size || payload.number !== page
        || !Number.isSafeInteger(total) || Number(total) < 0 || !Number.isSafeInteger(pages)
        || Number(pages) < 0 || Number(pages) > maxPages || payload.totalElements !== total
        || payload.totalPages !== pages || payload.numberOfElements !== payload.content.length
        || payload.last !== (page >= Number(pages) - 1)) residencyFailure('PAGINATION');
      for (const item of payload.content) {
        const row = providerObject(item);
        const id = identify(row);
        if (rows.has(id)) residencyFailure('PAGINATION_DUPLICATE');
        rows.set(id, row);
      }
      if (payload.last) {
        if (rows.size !== total || (total === 0 ? ![0, 1].includes(Number(pages)) : page + 1 !== pages)) {
          residencyFailure('PAGINATION');
        }
        return rows;
      }
      if (!payload.content.length || rows.size >= Number(total)) residencyFailure('PAGINATION');
    }
    return residencyFailure('PAGINATION_LIMIT');
  }

  private async residencyAdminReader(deadline: number, purpose: 'sync' | 'quote' = 'sync', scan = false,
    cancellation?: AbortSignal): Promise<ResidencyAdminReader> {
    cancellation?.throwIfAborted();
    const fail = (): never => { throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE' }); };
    this.assertResidencyReadEnabled(purpose);
    const bounded = async <T>(work: () => Promise<T>): Promise<T> => {
      const remaining = Math.floor(deadline - Date.now());
      if (!Number.isFinite(remaining) || remaining <= 0) return fail();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE' })), remaining);
      })]); } finally { if (timer) clearTimeout(timer); }
    };
    const token = await bounded(() => this.requireAccessToken());
    cancellation?.throwIfAborted();
    const resolved = await bounded(() => this.getResolvedSettings());
    try {
      const base = new URL(resolved.config.baseUrl);
      if (base.origin !== 'https://api.vivacrm.ru' || base.username || base.password) return fail();
    } catch { return fail(); }
    const read = async (path: string, timing?: { headersMs?: number }): Promise<Record<string, unknown>> => {
      cancellation?.throwIfAborted();
      const requestStart = Date.now();
      const remaining = deadline - requestStart;
      if (remaining <= 0) return fail();
      const url = new URL(path, 'https://api.vivacrm.ru').toString();
      const limit = scan && path.startsWith('/api/v1/transactions?') ? 16_000 : 8_000;
      // Some transports may not settle body reads/cancellation on abort. Keep a
      // separate deadline for the caller, including a stalled response after headers.
      const controller = new AbortController();
      const signal = cancellation ? AbortSignal.any([cancellation, controller.signal]) : controller.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new DOMException('Residency read deadline', 'TimeoutError');
          reject(error);
          controller.abort(error);
        }, Math.min(remaining, limit));
      });
      const receive = async () => {
        const response = await fetch(url, { method: 'GET', redirect: 'error',
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal });
        if (timing) timing.headersMs = Date.now() - requestStart;
        if (scan && !response.redirected && response.url === url && [502, 503, 504].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          residencyFailure('SCAN_TRANSIENT');
        }
        if (response.status !== 200 || response.redirected || response.url !== url) return fail();
        const reader = response.body?.getReader();
        if (!reader) return fail();
        const chunks: Uint8Array[] = []; let bytes = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 1048576) return fail();
            chunks.push(chunk.value);
          }
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!this.isRecord(parsed)) return fail();
          return parsed;
        } catch (error) {
          // A body interrupted after headers may report AbortError instead of TimeoutError.
          if (scan && signal.aborted && error instanceof Error && error.name === 'AbortError') throw signal.reason;
          throw error;
        } finally { reader.releaseLock(); }
      };
      try { return await Promise.race([receive(), timeout]); }
      catch (error) { controller.abort(); throw error; }
      finally { if (timer) clearTimeout(timer); }
    };
    if (!scan) return read;
    return async path => {
      const started = Date.now();
      // Only aggregate timings. Paths include account and product identifiers.
      const timing: { headersMs?: number } = {};
      const resource = path.startsWith('/api/v1/studios?') ? 'studios' : 'transactions';
      try {
        const result = await read(path, timing);
        const elapsedMs = Date.now() - started;
        if (elapsedMs >= 5000) {
          this.logger.warn(JSON.stringify({ type: 'residency_scan_read', resource, reason: 'SLOW_SUCCESS',
            elapsedMs, headersMs: timing.headersMs }));
        }
        return result;
      }
      catch (error) {
        const cause = (error as { cause?: { code?: string } })?.cause?.code;
        const timeout = error instanceof Error && error.name === 'TimeoutError';
        const transport = ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(cause ?? '');
        const gateway = error instanceof ServiceUnavailableException
          && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_SCAN_TRANSIENT';
        if (timeout || transport || gateway) {
          this.logger.warn(JSON.stringify({ type: 'residency_scan_read', resource, headersMs: timing.headersMs, reason: timeout ? 'TIMEOUT' : transport ? 'TRANSPORT' : 'GATEWAY',
            elapsedMs: Date.now() - started }));
          residencyFailure('SCAN_TRANSIENT');
        }
        throw error;
      }
    };
  }

  async inspectSubscriptionProduct(input: {
    productId: string;
    clientId: string;
    studioId: string;
  }): Promise<VivaSubscriptionProductEvidence> {
    const enabled = ['1', 'true', 'yes'].includes(
      String(process.env.SUBSCRIPTIONS_PROVIDER_MAPPING_PREVIEW_ENABLED ?? '')
        .trim()
        .toLowerCase()
    );
    if (!enabled) {
      throw new ServiceUnavailableException({
        code: 'SUBSCRIPTIONS_PROVIDER_MAPPING_PREVIEW_DISABLED',
        message: 'Viva subscription product preview is disabled'
      });
    }
    const productId = this.normalizeOptional(input.productId);
    const clientId = this.normalizeOptional(input.clientId);
    const studioId = this.normalizeOptional(input.studioId);
    if (!productId || !clientId || !studioId) {
      throw new BadRequestException({
        code: 'SUBSCRIPTIONS_PROVIDER_MAPPING_PREVIEW_INPUT_INVALID',
        message: 'Viva productId, clientId and studioId are required'
      });
    }

    const token = await this.requireAccessToken();
    const resolved = await this.getResolvedSettings();
    let product: VivaAdminProductResolution | null;
    try {
      product = await this.resolveSubscriptionProductCard({
        token,
        baseUrl: resolved.config.baseUrl,
        productId,
        clientId,
        studioId
      });
    } catch (error) {
      if (error instanceof VivaAdminHttpError && error.status === 404) {
        throw new BadRequestException({
          code: 'SUBSCRIPTIONS_PROVIDER_PRODUCT_NOT_CONFIRMED',
          message: 'Viva subscription product was not confirmed by exact id'
        });
      }
      if (error instanceof VivaAdminHttpError
        && error.status >= 400
        && error.status < 500
        && ![401, 403, 429].includes(error.status)) {
        throw new BadRequestException({
          code: 'SUBSCRIPTIONS_PROVIDER_EVIDENCE_REQUEST_REJECTED',
          message: 'Viva rejected the subscription product evidence request'
        });
      }
      throw new ServiceUnavailableException({
        code: error instanceof VivaAdminHttpError && [401, 403].includes(error.status)
          ? 'SUBSCRIPTIONS_PROVIDER_EVIDENCE_AUTH_UNAVAILABLE'
          : 'SUBSCRIPTIONS_PROVIDER_EVIDENCE_UNAVAILABLE',
        message: 'Viva subscription product evidence is temporarily unavailable'
      });
    }
    if (!product || product.id !== productId) {
      throw new BadRequestException({
        code: 'SUBSCRIPTIONS_PROVIDER_PRODUCT_NOT_CONFIRMED',
        message: 'Viva subscription product was not confirmed by exact id'
      });
    }

    const observedAt = new Date().toISOString();
    const sanitized = {
      provider: 'VIVA' as const,
      providerProductId: product.id,
      name: product.name?.slice(0, 240) ?? null,
      type: product.type?.slice(0, 120) ?? null,
      providerReportedCost: Number.isSafeInteger(product.costMinor)
        ? product.costMinor ?? null
        : null,
      costUnit: 'UNVERIFIED' as const,
      observedAt
    };
    const digest = createHash('sha256')
      .update(JSON.stringify({
        schemaVersion: 1,
        studioContext: studioId,
        ...sanitized
      }))
      .digest('hex');
    return {
      ...sanitized,
      evidenceRef: `evidence:viva-product:${digest}`
    };
  }

  async createTournamentEnergyCheckout(
    input: VivaAdminTournamentEnergyCheckoutInput
  ): Promise<VivaAdminTournamentEnergyCheckoutResult> {
    const clientPhone = this.normalizePhone(input.clientPhone);
    const studioId = this.normalizeOptional(input.studioId);
    const discountReason = this.normalizeOptional(input.discountReason);
    if (!clientPhone || !studioId || !discountReason) {
      throw new BadRequestException('Client phone, studioId and discount reason are required');
    }
    if (!Number.isFinite(input.baseAmountMinor) || input.baseAmountMinor <= 0) {
      throw new BadRequestException('Base amount must be a positive minor-unit integer');
    }
    if (!Number.isFinite(input.discountAmountMinor) || input.discountAmountMinor < 0) {
      throw new BadRequestException('Discount amount must be a non-negative minor-unit integer');
    }

    const token = await this.resolveAccessToken();
    if (!token) {
      throw new InternalServerErrorException('Viva admin API token is not configured');
    }

    const resolved = await this.getResolvedSettings();
    const client = await this.resolveAdminClient({
      token,
      baseUrl: resolved.config.baseUrl,
      phone: clientPhone,
      clientId: this.normalizeOptional(input.clientId)
    });
    if (!client) {
      throw new BadRequestException('Viva client was not found by checkout phone');
    }

    const product = await this.resolveTournamentEnergyProduct({
      token,
      baseUrl: resolved.config.baseUrl,
      studioId,
      clientPhone,
      productName: input.productName
    });
    if (!product) {
      throw new BadRequestException('Viva product "Энергия турниры" was not found');
    }

    const detailedProduct =
      await this.resolveSubscriptionProductCard({
        token,
        baseUrl: resolved.config.baseUrl,
        productId: product.id,
        clientId: client.id,
        studioId
      }) ?? product;
    const productCostMinor = detailedProduct.costMinor ?? product.costMinor;
    if (
      productCostMinor !== undefined &&
      productCostMinor !== Math.trunc(input.baseAmountMinor)
    ) {
      throw new BadRequestException('Viva product cost does not match checkout base amount');
    }

    try {
      await this.fetchAdminJson(
        `/api/v1/contracts/clients/${encodeURIComponent(client.id)}?productIds=${encodeURIComponent(product.id)}`,
        token,
        resolved.config.baseUrl
      );
    } catch (error) {
      throw new BadRequestException(`Viva contract check failed: ${String(error)}`);
    }

    const inflightKey = [
      client.id,
      studioId,
      product.id,
      discountReason,
      Math.trunc(input.baseAmountMinor),
      Math.trunc(input.discountAmountMinor)
    ].join('|');
    const existingInflight = this.tournamentEnergyCheckoutInflight.get(inflightKey);
    if (existingInflight) {
      return existingInflight;
    }

    const checkoutPromise = this.createOrReuseTournamentEnergyCheckout({
      token,
      baseUrl: resolved.config.baseUrl,
      clientId: client.id,
      clientPhone,
      studioId,
      productId: product.id,
      paymentMethod: input.paymentMethod,
      amountMinor: Math.trunc(input.baseAmountMinor) - Math.trunc(input.discountAmountMinor),
      discountAmountMinor: Math.trunc(input.discountAmountMinor),
      discountReason,
      successUrl: input.successUrl,
      failUrl: input.failUrl
    });
    this.tournamentEnergyCheckoutInflight.set(inflightKey, checkoutPromise);
    try {
      return await checkoutPromise;
    } finally {
      if (this.tournamentEnergyCheckoutInflight.get(inflightKey) === checkoutPromise) {
        this.tournamentEnergyCheckoutInflight.delete(inflightKey);
      }
    }
  }

  /**
   * Admin booking of a client on an exercise, as the Viva cabinet does it
   * (`POST /api/v1/exercises/{id}/bookings`, `paymentType: ON_PLACE`; payment follows through
   * `createBookingPaymentCheckout` with the returned booking id). Viva has no idempotency key:
   * only a definite 4xx is a rejection; transport errors, timeouts and 5xx are UNKNOWN and must
   * be resolved by reading the exercise bookings, never by a repost.
   */
  async createExerciseBooking(input: {
    exerciseId: string;
    clientId: string;
    phone: string;
    forbidRedirect?: boolean;
    recoverCreatedLocation?: boolean;
    dispatchBeforeMs?: number;
    beforeResidencyDispatch?: () => Promise<boolean>;
  }): Promise<
    | { outcome: 'CREATED'; bookingId: string }
    | { outcome: 'REJECTED'; reasonCode: string }
    | { outcome: 'UNKNOWN'; reasonCode: string }
  > {
    const exerciseId = this.normalizeOptional(input.exerciseId);
    const clientId = this.normalizeOptional(input.clientId);
    const phone = this.normalizePhone(input.phone);
    if (!exerciseId || !clientId || !phone) return { outcome: 'REJECTED', reasonCode: 'BOOKING_INPUT_INVALID' };
    const token = await this.resolveAccessToken();
    if (!token) return { outcome: 'REJECTED', reasonCode: 'VIVA_ADMIN_TOKEN_NOT_CONFIGURED' };
    const resolved = await this.getResolvedSettings();
    if (input.beforeResidencyDispatch && !await input.beforeResidencyDispatch()) {
      return { outcome: 'REJECTED', reasonCode: 'RESIDENCY_7291_STOP_BEFORE_BOOKING_POST' };
    }
    if (input.dispatchBeforeMs !== undefined
      && (!Number.isSafeInteger(input.dispatchBeforeMs) || Date.now() >= input.dispatchBeforeMs)) {
      return { outcome: 'UNKNOWN', reasonCode: 'BOOKING_DISPATCH_WINDOW_CLOSED' };
    }
    const bookingPath = `/api/v1/exercises/${encodeURIComponent(exerciseId)}/bookings`;
    let createdLocationId: string | undefined;
    let payload: unknown;
    try {
      payload = await this.fetchAdminJsonWithBody(
        bookingPath,
        token,
        resolved.config.baseUrl,
        { phone: phone.replace(/\D/g, ''), clientId, paymentType: 'ON_PLACE' },
        input.recoverCreatedLocation || input.forbidRedirect ? 'error' : undefined,
        input.recoverCreatedLocation ? (status, response) => {
          if (status === 201) createdLocationId = this.readFprBookingLocation(response, bookingPath, clientId);
        } : undefined
      );
    } catch (error) {
      if (error instanceof VivaAdminRequestRejectedError) {
        const status = error.providerStatus;
        if (status >= 400 && status < 500 && status !== 408) {
          return { outcome: 'REJECTED', reasonCode: `PROVIDER_${status}` };
        }
        return { outcome: 'UNKNOWN', reasonCode: `PROVIDER_${status}` };
      }
      return { outcome: 'UNKNOWN', reasonCode: 'PROVIDER_TRANSPORT' };
    }
    const booking = this.unwrapRecord(payload);
    const bookingId = this.pickString(booking?.id);
    if (input.recoverCreatedLocation) {
      if ((createdLocationId && bookingId && bookingId !== createdLocationId)
        || (booking?.bookingId != null && booking.bookingId !== bookingId)) {
        return { outcome: 'UNKNOWN', reasonCode: 'PROVIDER_BOOKING_ACK_CONFLICT' };
      }
      if (payload == null && createdLocationId) return { outcome: 'CREATED', bookingId: createdLocationId };
    }
    return bookingId
      ? { outcome: 'CREATED', bookingId }
      : { outcome: 'UNKNOWN', reasonCode: 'PROVIDER_RESPONSE_WITHOUT_ID' };
  }

  private readFprBookingLocation(response: Response, requestPath: string, clientId: string): string | undefined {
    const origin = 'https://api.vivacrm.ru';
    const location = response.headers.get('location');
    if (!location || response.redirected || response.url !== origin + requestPath) return;
    try {
      const resource = new URL(location, origin);
      if (resource.origin !== origin || resource.username || resource.password || resource.search || resource.hash) return;
      const prefixes = [requestPath + '/', `/api/v1/clients/${encodeURIComponent(clientId)}/bookings/`];
      const prefix = prefixes.find(value => resource.pathname.startsWith(value));
      const bookingId = prefix && resource.pathname.slice(prefix.length);
      return bookingId && /^[A-Za-z0-9._:-]{1,200}$/.test(bookingId) ? bookingId : undefined;
    } catch { return; }
  }

  async createBookingPaymentCheckout(
    input: VivaAdminBookingPaymentCheckoutInput
  ): Promise<VivaAdminBookingPaymentCheckoutResult> {
    const dispatch = input.residencyZeroDispatch;
    if (input.paymentMethod !== 'NO_PAYMENT' || !dispatch) return this.createBookingPaymentCheckoutInternal(input);
    const trace = this.createResidencyZeroTrace(dispatch, 'CREATE_TRANSACTION');
    try {
      return await this.createBookingPaymentCheckoutInternal(input, trace);
    } catch (error) {
      trace.fail(error);
      throw error;
    }
  }

  private async createBookingPaymentCheckoutInternal(
    input: VivaAdminBookingPaymentCheckoutInput, trace?: ResidencyZeroTrace
  ): Promise<VivaAdminBookingPaymentCheckoutResult> {
    const clientPhone = this.normalizePhone(input.clientPhone);
    const studioId = this.normalizeOptional(input.studioId);
    const discountReason = this.normalizeOptional(input.discountReason);
    const bookingIds = Array.from(
      new Set(
        (Array.isArray(input.bookingIds) ? input.bookingIds : [])
          .map((bookingId) => this.normalizeOptional(bookingId))
          .filter((bookingId): bookingId is string => Boolean(bookingId))
      )
    );
    if (!clientPhone || !studioId || !discountReason || bookingIds.length === 0) {
      throw new BadRequestException(
        'Client phone, studioId, bookingIds and discount reason are required'
      );
    }

    const amountMinor = Math.trunc(input.amountMinor);
    const baseAmountMinor = Math.trunc(input.baseAmountMinor);
    const discountAmountMinor = Math.trunc(input.discountAmountMinor);
    if (!Number.isFinite(amountMinor) || amountMinor < 0) {
      throw new BadRequestException('Amount must be a non-negative minor-unit integer');
    }
    if (!Number.isFinite(baseAmountMinor) || baseAmountMinor <= 0) {
      throw new BadRequestException('Base amount must be a positive minor-unit integer');
    }
    if (!Number.isFinite(discountAmountMinor) || discountAmountMinor < 0) {
      throw new BadRequestException('Discount amount must be a non-negative minor-unit integer');
    }
    if (baseAmountMinor - discountAmountMinor !== amountMinor) {
      throw new BadRequestException('Booking payment discount does not match checkout amount');
    }

    const zeroResidencyCheckout = input.paymentMethod === 'NO_PAYMENT';
    const exactFprCheckout = input.exactFprService === true;
    const exactResidencyCheckout = zeroResidencyCheckout || input.exactResidencyService === true || exactFprCheckout;
    if (exactFprCheckout && (zeroResidencyCheckout || input.exactResidencyService || !input.clientId || !input.productId
      || input.bookingIds.length !== 1 || !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0
      || !Number.isSafeInteger(input.baseAmountMinor) || !Number.isSafeInteger(input.discountAmountMinor)
      || discountAmountMinor !== Math.floor(baseAmountMinor / 2)
      || !/^PH-FPR:[a-f0-9]{64}$/.test(discountReason))) {
      throw new BadRequestException('Invalid exact FPR checkout');
    }
    if (input.exactResidencyService && (input.productId !== VIVA_RESIDENT_DAY_SERVICE || !input.clientId
      || input.bookingIds.length !== 1 || !Number.isSafeInteger(input.amountMinor)
      || !Number.isSafeInteger(input.baseAmountMinor) || !Number.isSafeInteger(input.discountAmountMinor)
      || (!zeroResidencyCheckout && discountAmountMinor !== Math.floor(baseAmountMinor / 2)))) {
      throw new BadRequestException('Invalid exact Residency checkout');
    }
    if (zeroResidencyCheckout && (input.amountMinor !== 0 || !Number.isSafeInteger(input.baseAmountMinor)
      || input.discountAmountMinor !== input.baseAmountMinor || input.productId !== VIVA_RESIDENT_DAY_SERVICE
      || !this.normalizeOptional(input.clientId) || bookingIds.length !== 1 || input.bookingIds.length !== 1)) {
      throw new BadRequestException('No-payment checkout requires one exact Residency booking and full discount');
    }

    trace?.enter('TOKEN');
    const token = await this.resolveAccessToken();
    if (!token) {
      throw new InternalServerErrorException('Viva admin API token is not configured');
    }

    const resolved = await this.getResolvedSettings();
    trace?.enter('CLIENT');
    const bookedClient = input.verifiedResidencyBooking === undefined ? undefined
      : await this.resolveResidencyZeroBookingClient(input, bookingIds[0], studioId, clientPhone);
    const client = bookedClient ?? await this.resolveAdminClient({
      token, baseUrl: resolved.config.baseUrl, phone: clientPhone,
      clientId: this.normalizeOptional(input.clientId), requireExactOwner: exactResidencyCheckout
    });
    if (!client || (exactResidencyCheckout && client.id !== input.clientId)) {
      throw new BadRequestException('Viva client was not found by checkout phone');
    }

    trace?.enter('PRODUCT');
    const product = await this.resolveAvailableBookingProduct({
      token,
      baseUrl: resolved.config.baseUrl,
      studioId,
      clientId: client.id,
      bookingIds,
      productId: input.productId,
      productName: input.productName,
      requireExactId: exactResidencyCheckout
    });
    if (!product) {
      throw new BadRequestException('Viva booking payment product was not found');
    }
    if ((exactResidencyCheckout || product.costMinor !== undefined) && product.costMinor !== baseAmountMinor) {
      throw new BadRequestException('Viva booking product cost does not match checkout base amount');
    }

    const productType = (product.type ?? (exactResidencyCheckout ? '' : 'SERVICE')).toUpperCase();
    if (productType !== 'SERVICE') {
      throw new BadRequestException('Viva booking payment product must be SERVICE');
    }

    trace?.enter('CONTRACT');
    try {
      await this.fetchAdminJson(
        `/api/v1/contracts/clients/${encodeURIComponent(client.id)}?productIds=${encodeURIComponent(product.id)}`,
        token,
        resolved.config.baseUrl
      );
    } catch (error) {
      if (trace) throw error;
      throw new BadRequestException(`Viva contract check failed: ${String(error)}`);
    }

    const payload = {
      clientPhone: this.formatPhoneForViva(clientPhone),
      ...(exactResidencyCheckout ? { clientId: client.id } : {}),
      paymentMethod: input.paymentMethod,
      products: [
        {
          id: product.id,
          count: 1,
          customAmount: null,
          type: 'SERVICE',
          discount: discountAmountMinor,
          bookingIds
        }
      ],
      studioId,
      discountReason,
      offlineTillId: null,
      deposit: 0
    };

    const createTransaction = () => this.fetchAdminJsonWithBody(
      '/api/v1/transactions',
      token,
      resolved.config.baseUrl,
      payload,
      exactResidencyCheckout || input.forbidRedirect ? 'error' : undefined,
      trace?.onResponse
    );
    let responsePayload: unknown;
    if (trace && input.residencyZeroDispatch) {
      responsePayload = await this.postResidencyZeroDispatch(
        input.residencyZeroDispatch, input.dispatchBeforeMs, input.beforeResidencyDispatch, trace, createTransaction);
    } else {
      if (input.beforeResidencyDispatch) await this.assertResidency7291Open(input.beforeResidencyDispatch);
      this.assertResidency7291DispatchWindow(input.dispatchBeforeMs);
      responsePayload = await createTransaction();
    }
    if (zeroResidencyCheckout) {
      // A create response identifies the attempt. Only independent booking, transaction
      // and visit readbacks may settle the included-entry journal.
      const transactionId = this.pickString(this.unwrapRecord(responsePayload)?.id);
      if (!transactionId || !/^[A-Za-z0-9._:-]{1,200}$/.test(transactionId)) {
        throw new ServiceUnavailableException('Viva no-payment transaction outcome is unknown');
      }
      trace?.ack();
      return { clientId: client.id, productId: product.id, bookingIds, transactionId, raw: responsePayload };
    }

    if (exactFprCheckout) {
      // The write response is only a hint. In particular a product may have
      // its own id before the transaction id in the native response.
      const root = this.isRecord(responsePayload) ? responsePayload : undefined;
      const data = this.isRecord(root?.data) ? root.data : undefined;
      const containers = [root, data, root?.transaction, data?.transaction].filter(this.isRecord);
      const ids = containers.flatMap(row => [row.id, row.transactionId, row.transaction_id]).filter(value => value != null);
      const id = ids[0];
      const transactionId = typeof id === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(id)
        && ids.every(value => value === id) ? id : undefined;
      return { clientId: client.id, productId: product.id, bookingIds, transactionId };
    }

    const parsed = this.parseAdminTransactionResponse(responsePayload);
    const toPayMinor = parsed.paid === true ? 0 : parsed.toPayMinor ?? amountMinor;
    if (toPayMinor > 0 && !parsed.paymentUrl && parsed.paid !== true) {
      throw new BadRequestException('Viva created a payable transaction without payment URL');
    }
    if (toPayMinor > 0 && toPayMinor !== amountMinor) {
      throw new BadRequestException('Viva transaction amount does not match checkout amount');
    }

    return {
      clientId: client.id,
      productId: product.id,
      bookingIds,
      transactionId: parsed.transactionId,
      paymentUrl: parsed.paymentUrl,
      toPayMinor,
      paymentExpiresAt: parsed.paymentExpiresAt,
      paid: parsed.paid,
      raw: responsePayload
    };
  }

  async getSettings(): Promise<VivaAdminSettingsSnapshot> {
    const resolved = await this.getResolvedSettings();
    return this.toSettingsSnapshot(resolved.config, resolved.source);
  }

  async updateSettings(input: UpdateVivaAdminSettingsInput): Promise<VivaAdminSettingsSnapshot> {
    if (!this.db) {
      throw new InternalServerErrorException(
        'MongoDB is not configured for Viva settings persistence'
      );
    }

    const resolved = await this.getResolvedSettings();
    const nextConfig: VivaAdminSettingsRecord = {
      key: this.configKey,
      baseUrl: this.normalizeBaseUrl(input.baseUrl) || resolved.config.baseUrl,
      tokenUrl: this.normalizeTokenUrl(input.tokenUrl) || resolved.config.tokenUrl,
      clientId: this.normalizeString(input.clientId) || resolved.config.clientId,
      username: this.normalizeOptional(input.username) || resolved.config.username,
      staticToken: resolved.config.staticToken,
      password: resolved.config.password,
      updatedAt: new Date().toISOString(),
      updatedBy: this.normalizeOptional(input.updatedBy) || resolved.config.updatedBy
    };

    const nextStaticToken = this.normalizeOptional(input.staticToken);
    if (typeof input.staticToken === 'string' && nextStaticToken) {
      nextConfig.staticToken = nextStaticToken;
    }

    const nextPassword = this.normalizeOptional(input.password);
    if (typeof input.password === 'string' && nextPassword) {
      nextConfig.password = nextPassword;
    }

    await this.settings().updateOne(
      { key: this.configKey },
      { $set: nextConfig },
      { upsert: true }
    );

    this.settingsCache = nextConfig;
    this.settingsLoaded = true;
    this.tokenCache = null;
    this.tokenInflight = null;
    this.cache.clear();
    this.missingConfigLogged = false;

    return this.toSettingsSnapshot(nextConfig, 'mongo');
  }

  private async fetchClientCabinetByPhone(phone: string): Promise<VivaClientCabinetLookup> {
    const token = await this.resolveAccessToken();
    if (!token) {
      return { phone, status: 'DISABLED' };
    }

    const resolved = await this.getResolvedSettings();
    let client: Record<string, unknown> | undefined;
    const lookupPhones = this.buildClientSearchPhoneQueries(phone);
    for (const lookupPhone of lookupPhones) {
      const url = new URL('/api/v1/clients', `${resolved.config.baseUrl}/`);
      url.searchParams.set('phone', lookupPhone);
      url.searchParams.set('page', '0');
      url.searchParams.set('size', '1');

      const response = await fetch(url.toString(), {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`
        },
        signal: this.buildAbortSignal()
      });
      if (!response.ok) {
        this.logger.warn(
          `Viva CRM lookup failed for ${this.maskPhoneForLog(lookupPhone)}: ${response.status}`
        );
        continue;
      }
      const payload = (await response.json().catch(() => null)) as VivaClientsSearchResponse | null;
      client = this.extractClientRecord(payload);
      if (client) {
        break;
      }
    }
    const vivaClientId = client ? this.extractClientId(client) : undefined;
    if (!vivaClientId) {
      return { phone, status: 'NOT_FOUND' };
    }

    const displayName = client ? this.extractClientName(client) : undefined;
    const avatarUrl = client ? this.extractClientAvatarUrl(client) ?? null : null;
    return {
      phone,
      status: 'FOUND',
      vivaClientId,
      vivaCabinetUrl: `https://cabinet.vivacrm.ru/clients/${encodeURIComponent(vivaClientId)}`,
      displayName,
      avatarUrl
    };
  }

  private async resolveResidencyZeroBookingClient(input: VivaAdminBookingPaymentCheckoutInput,
    bookingId: string, studioId: string, phone: string): Promise<VivaAdminClientResolution | undefined> {
    // The owner checkout already re-read this exact unpaid booking from Viva.
    // Search result rows can omit the phone even when the booking carries it.
    const booking = input.verifiedResidencyBooking!;
    const client = this.isRecord(booking.client) ? booking.client : undefined;
    if (input.paymentMethod !== 'NO_PAYMENT' || input.exactResidencyService !== true || !input.residencyZeroDispatch
      || !input.clientId || !client || client.id !== input.clientId || booking.id !== bookingId
      || typeof booking.exerciseId !== 'string' || !booking.exerciseId
      || providerObject(booking.studio)?.id !== studioId
      || providerObject(booking.exerciseDirection)?.id !== 7291 || providerObject(booking.exerciseType)?.id !== 839
      || booking.isCancelled !== false || booking.cancelled === true || booking.canceled === true
      || booking.settled !== false || booking.transactionId != null
      || booking.clientSubscriptionId !== null || booking.freeVisitId !== null) {
      throw new BadRequestException('Viva Residency booking owner could not be verified');
    }
    let bookedPhone = this.extractClientPhone(client);
    if (!bookedPhone) {
      const readDeadline = Math.min(input.dispatchBeforeMs ?? Infinity, Date.now() + 8000);
      const roster = await this.readActiveExerciseBookings(booking.exerciseId, readDeadline).catch(() => undefined);
      const matches = roster?.filter(member => member.id === bookingId);
      if (matches?.length === 1) {
        const member = matches[0];
        const rosterClient = this.isRecord(member.client) ? member.client : undefined;
        if (rosterClient?.id !== input.clientId || member.isCancelled !== false
          || member.cancelled === true || member.canceled === true
          || ['CANCELLED', 'CANCELED'].includes(String(member.status ?? '').toUpperCase())
          || member.transactionId != null || member.clientSubscriptionId != null || member.freeVisitId != null
          || (member.exerciseId != null && member.exerciseId !== booking.exerciseId)
          || (member.studio != null && (!this.isRecord(member.studio) || member.studio.id !== studioId))) {
          throw new BadRequestException('Viva Residency roster booking did not match checkout');
        }
        bookedPhone = this.extractClientPhone(rosterClient);
      } else if (roster) {
        throw new BadRequestException('Viva Residency booking was not found uniquely in the active roster');
      }
    }
    if (bookedPhone === undefined) return undefined;
    if (bookedPhone !== phone) throw new BadRequestException('Viva Residency booking phone did not match checkout');
    return { id: input.clientId, phone: bookedPhone };
  }

  private async resolveAdminClient(input: {
    token: string;
    baseUrl: string;
    phone: string;
    clientId?: string;
    requireExactOwner?: boolean;
  }): Promise<VivaAdminClientResolution | null> {
    const expectedPhone = this.normalizePhone(input.phone);
    if (!expectedPhone) {
      return null;
    }

    const expectedId = this.normalizeOptional(input.clientId);
    let records: Record<string, unknown>[] = [];
    const phoneQueries = this.buildClientSearchPhoneQueries(expectedPhone);
    for (const queryPhone of phoneQueries) {
      try {
        const payload = await this.fetchAdminJson(
          `/api/v2/search/clients?q=${encodeURIComponent(queryPhone)}`,
          input.token,
          input.baseUrl
        );
        records = this.unwrapRecords(payload);
      } catch (error) {
        this.logger.warn(
          `Viva admin client search failed for ${this.maskPhoneForLog(queryPhone)}: ${this.summarizeLogError(error)}`
        );
        continue;
      }
      if (records.length > 0) {
        break;
      }
    }
    if (input.requireExactOwner) {
      const matches = records.filter(record => this.extractClientId(record) === expectedId
        && this.extractClientPhone(record) === expectedPhone);
      return expectedId && matches.length === 1 ? { id: expectedId, phone: expectedPhone, raw: matches[0] } : null;
    }
    const selected =
      (expectedId
        ? records.find((record) => this.extractClientId(record) === expectedId)
        : undefined)
      ?? records.find((record) => this.extractClientPhone(record) === expectedPhone)
      ?? records[0];

    if (selected) {
      const id = this.extractClientId(selected);
      if (!id) {
        return null;
      }
      if (expectedId && id !== expectedId) {
        throw new BadRequestException('Viva client id does not match checkout phone');
      }
      return {
        id,
        phone: this.extractClientPhone(selected),
        displayName: this.extractClientName(selected),
        raw: selected
      };
    }

    const lookup = await this.lookupClientCabinetByPhone(expectedPhone);
    if (!lookup || lookup.status !== 'FOUND' || !lookup.vivaClientId) {
      return this.resolveAdminClientFromProvidedIdFallback({
        expectedId,
        expectedPhone
      });
    }
    if (expectedId && lookup.vivaClientId !== expectedId) {
      throw new BadRequestException('Viva client id does not match checkout phone');
    }
    return {
      id: lookup.vivaClientId,
      phone: expectedPhone,
      displayName: lookup.displayName
    };
  }

  private resolveAdminClientFromProvidedIdFallback(input: {
    expectedId?: string;
    expectedPhone: string;
  }): VivaAdminClientResolution | null {
    const expectedId = this.normalizeOptional(input.expectedId);
    if (!expectedId) {
      return null;
    }
    this.logger.warn(
      `Viva client search by phone returned no records, using provided clientId=${expectedId}`
    );
    return {
      id: expectedId,
      phone: input.expectedPhone
    };
  }

  private async resolveTournamentEnergyProduct(input: {
    token: string;
    baseUrl: string;
    studioId: string;
    clientPhone: string;
    productName?: string;
  }): Promise<VivaAdminProductResolution | null> {
    const searchName =
      this.normalizeOptional(process.env.TOURNAMENT_ENERGY_PRODUCT_SEARCH_NAME)
      ?? 'Энергия т';
    const query = new URLSearchParams();
    query.set('size', '5');
    query.set('sort', 'name,asc');
    query.set('name', searchName);
    query.set('studioId', input.studioId);
    query.set('clientPhone', this.formatPhoneForViva(input.clientPhone));

    const payload = await this.fetchAdminJson(
      `/api/v1/products?${query.toString()}`,
      input.token,
      input.baseUrl
    );
    const records = this.unwrapRecords(payload);
    const configuredIds = this.parseCsvList(process.env.TOURNAMENT_ENERGY_SUBSCRIPTION_IDS);
    const expectedName = this.normalizeOptional(input.productName) ?? 'Энергия турниры';
    const selected =
      (configuredIds.length > 0
        ? records.find((record) => {
            const id = this.pickString(record.id);
            return id ? configuredIds.includes(id) : false;
          })
        : undefined)
      ?? records.find((record) => this.isTournamentEnergyProduct(record, expectedName));

    return selected ? this.toAdminProductResolution(selected) : null;
  }

  private async resolveSubscriptionProductCard(input: {
    token: string;
    baseUrl: string;
    productId: string;
    clientId: string;
    studioId: string;
  }): Promise<VivaAdminProductResolution | null> {
    const query = new URLSearchParams();
    query.set('clientId', input.clientId);
    query.set('studioId', input.studioId);
    const payload = await this.fetchAdminJson(
      `/api/v1/products/subscriptions/${encodeURIComponent(input.productId)}?${query.toString()}`,
      input.token,
      input.baseUrl
    );
    const record = this.unwrapRecord(payload);
    return record ? this.toAdminProductResolution(record) : null;
  }

  private async resolveAvailableBookingProduct(input: {
    token: string;
    baseUrl: string;
    studioId: string;
    clientId: string;
    bookingIds: string[];
    productId?: string;
    productName?: string;
    requireExactId?: boolean;
  }): Promise<VivaAdminProductResolution | null> {
    const payload = await this.fetchAdminJsonWithBody(
      '/api/v1/products/available/by-booking',
      input.token,
      input.baseUrl,
      {
        bookingIds: input.bookingIds,
        clientId: input.clientId,
        studioId: input.studioId
      },
      input.requireExactId ? 'error' : undefined
    );
    const records = this.unwrapRecords(payload);
    const expectedProductId = this.normalizeOptional(input.productId);
    if (input.requireExactId) {
      const matches = records.filter(record => this.pickString(record.id) === expectedProductId);
      const match = matches[0];
      const details: unknown = match?.pricingDetails;
      const linked = Array.isArray(details) && details.length === 1
        && this.unwrapRecord(details[0])?.clientBookingId === input.bookingIds[0];
      return matches.length === 1 && linked && typeof match.cost === 'number' && Number.isSafeInteger(match.cost)
        ? this.toAdminProductResolution(match) : null;
    }
    const configuredIds = this.parseCsvList(process.env.VIVA_BOOKING_PAYMENT_PRODUCT_IDS);
    const expectedName =
      this.normalizeOptional(input.productName) ??
      this.normalizeOptional(process.env.VIVA_BOOKING_PAYMENT_PRODUCT_NAME) ??
      '1/4 игры';
    const bookingIdSet = new Set(input.bookingIds);

    const selected =
      (expectedProductId
        ? records.find((record) => this.pickString(record.id) === expectedProductId)
        : undefined)
      ?? (configuredIds.length > 0
        ? records.find((record) => {
            const id = this.pickString(record.id);
            return id ? configuredIds.includes(id) : false;
          })
        : undefined)
      ?? records.find((record) =>
        this.isBookingPaymentProduct(record, expectedName, bookingIdSet)
      )
      ?? records.find((record) =>
        this.isVivaServiceProduct(record) && this.recordReferencesAnyBooking(record, bookingIdSet)
      );

    return selected ? this.toAdminProductResolution(selected) : null;
  }

  private parseAdminTransactionResponse(
    payload: unknown
  ): VivaAdminTransactionResponseParseResult {
    const toPayMinor = this.findFirstMatchingNumber(payload, (key) => {
      const normalizedKey = key.toLowerCase().replace(/[\s-]+/g, '_');
      return [
        'topay',
        'to_pay',
        'to_pay_minor',
        'topayminor',
        'payment_due',
        'payment_due_minor',
        'amount_to_pay',
        'amount_to_pay_minor'
      ].includes(normalizedKey);
    });
    const paymentUrl = this.findVivaCheckoutUrl(payload);
    const paid =
      (toPayMinor !== undefined && toPayMinor <= 0) ||
      this.isVivaTransactionPaid(payload);

    return {
      subscriptionId: this.findFirstMatchingString(payload, (key, value) => {
        const normalizedKey = key.toLowerCase().replace(/[\s-]+/g, '_');
        return Boolean(value) && [
          'clientsubscriptionid',
          'client_subscription_id',
          'subscriptionid',
          'subscription_id'
        ].includes(normalizedKey);
      }),
      transactionId: this.findFirstMatchingString(payload, (key, value) => {
        const normalizedKey = key.toLowerCase().replace(/[\s-]+/g, '_');
        return Boolean(value) && ['id', 'transactionid', 'transaction_id'].includes(normalizedKey);
      }),
      paymentUrl,
      toPayMinor,
      paymentExpiresAt: this.findFirstMatchingString(payload, (key, value) => {
        const normalizedKey = key.toLowerCase().replace(/[\s-]+/g, '_');
        if (![
          'paymentduedate',
          'payment_due_date',
          'paymentexpiresat',
          'payment_expires_at',
          'expiresat',
          'expires_at',
          'duedate',
          'due_date'
        ].includes(normalizedKey)) {
          return false;
        }
        return Number.isFinite(Date.parse(value));
      }),
      paid
    };
  }

  private toAdminProductResolution(record: Record<string, unknown>): VivaAdminProductResolution | null {
    const id =
      this.pickString(record.id) ??
      this.pickString(record.productId) ??
      this.pickString(record.subscriptionId);
    if (!id) {
      return null;
    }
    return {
      id,
      name: this.pickString(record.name) ?? this.pickString(record.title),
      type: this.pickString(record.type) ?? this.pickString(record.productType),
      costMinor: this.readMinorAmount(
        record.cost ??
        record.costMinor ??
        record.cost_minor ??
        record.amountMinor ??
        record.amount_minor
      ),
      raw: record
    };
  }

  private isBookingPaymentProduct(
    record: Record<string, unknown>,
    expectedName: string,
    bookingIds: Set<string>
  ): boolean {
    if (!this.isVivaServiceProduct(record)) {
      return false;
    }
    const normalizedName = String(
      this.pickString(record.name) ??
      this.pickString(record.title) ??
      ''
    ).trim().toLowerCase();
    const normalizedExpectedName = expectedName.trim().toLowerCase();
    if (
      normalizedName &&
      (normalizedName === normalizedExpectedName || normalizedName.includes(normalizedExpectedName))
    ) {
      return true;
    }

    return Boolean(normalizedName) && this.recordReferencesAnyBooking(record, bookingIds);
  }

  private isVivaServiceProduct(record: Record<string, unknown>): boolean {
    const type = (
      this.pickString(record.productType) ??
      this.pickString(record.type) ??
      ''
    ).toUpperCase();
    return !type || type === 'SERVICE';
  }

  private recordReferencesAnyBooking(
    value: unknown,
    bookingIds: Set<string>,
    seen = new Set<unknown>()
  ): boolean {
    if (bookingIds.size === 0) {
      return false;
    }
    const direct = this.pickString(value);
    if (direct && bookingIds.has(direct)) {
      return true;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) {
      return false;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.some((item) => this.recordReferencesAnyBooking(item, bookingIds, seen));
    }
    return Object.values(value as Record<string, unknown>).some((item) =>
      this.recordReferencesAnyBooking(item, bookingIds, seen)
    );
  }

  private isTournamentEnergyProduct(
    record: Record<string, unknown>,
    expectedName: string
  ): boolean {
    const id = this.pickString(record.id);
    const configuredIds = this.parseCsvList(process.env.TOURNAMENT_ENERGY_SUBSCRIPTION_IDS);
    if (id && configuredIds.includes(id)) {
      return true;
    }

    const normalizedName = String(
      this.pickString(record.name) ??
      this.pickString(record.title) ??
      ''
    ).trim().toLowerCase();
    const normalizedExpectedName = expectedName.trim().toLowerCase();
    return normalizedName === normalizedExpectedName || (
      /энерг/.test(normalizedName) && /турнир/.test(normalizedName)
    );
  }

  private extractClientPhone(candidate: Record<string, unknown>): string | undefined {
    const client = this.isRecord(candidate.client) ? candidate.client : null;
    return (
      this.normalizePhone(candidate.phone) ??
      this.normalizePhone(candidate.phoneNumber) ??
      this.normalizePhone(candidate.phone_number) ??
      this.normalizePhone(candidate.mobile) ??
      this.normalizePhone(candidate.clientPhone) ??
      this.normalizePhone(candidate.client_phone) ??
      (client
        ? this.normalizePhone(client.phone) ??
          this.normalizePhone(client.phoneNumber) ??
          this.normalizePhone(client.phone_number) ??
          this.normalizePhone(client.mobile)
        : undefined)
    );
  }

  private formatPhoneForViva(phone: unknown): string {
    const normalized = this.normalizePhone(phone) ?? String(phone ?? '').trim();
    return normalized.startsWith('+') ? normalized : `+${normalized}`;
  }

  private readMinorAmount(value: unknown): number | undefined {
    const numeric =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value.trim())
          : Number.NaN;
    if (!Number.isFinite(numeric) || numeric < 0) {
      return undefined;
    }
    return Math.trunc(numeric);
  }

  private pickFiniteNumber(value: unknown): number | undefined {
    const numeric = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    return Number.isFinite(numeric) ? numeric : undefined;
  }

  private summarizeResponseText(value: string): string | undefined {
    const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
    return normalized ? normalized.slice(0, 500) : undefined;
  }

  private summarizeError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    return message.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Unknown error';
  }

  private summarizeLogError(error: unknown): string {
    if (error instanceof VivaAdminHttpError || error instanceof VivaAdminRequestRejectedError) {
      const status = error instanceof VivaAdminHttpError
        ? error.status
        : error.providerStatus;
      return `${error.name}:status=${status}`;
    }
    return error instanceof Error && error.name ? error.name : 'UnknownError';
  }

  private maskPhoneForLog(phone: unknown): string {
    const normalized = this.normalizePhone(phone);
    if (!normalized) {
      return 'phone:invalid';
    }
    return `phone:***${normalized.slice(-4)}`;
  }

  private async updateClientCustomField(input: {
    clientId: string;
    field: VivaAdminClientRatingField;
    fieldId: string;
    value: string;
    token: string;
    baseUrl: string;
  }): Promise<VivaAdminClientRatingFieldUpdateResult> {
    const path =
      `/api/v1/clients/${encodeURIComponent(input.clientId)}`
      + `/custom-fields/${encodeURIComponent(input.fieldId)}`;
    const url = new URL(path, `${input.baseUrl}/`).toString();

    try {
      const response = await fetch(url, {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${input.token}`
        },
        body: JSON.stringify([input.value]),
        signal: this.buildAbortSignal()
      });
      const responseText = await response.text().catch(() => '');
      const responseSummary = this.summarizeResponseText(responseText);
      return {
        field: input.field,
        fieldId: input.fieldId,
        requestedValue: input.value,
        ok: response.ok,
        status: response.status,
        statusText: this.normalizeOptional(response.statusText),
        responseSummary
      };
    } catch (error) {
      return {
        field: input.field,
        fieldId: input.fieldId,
        requestedValue: input.value,
        ok: false,
        error: this.summarizeError(error)
      };
    }
  }

  async readResidency7291Studio(studioId: string): Promise<{ organizationId: string; onlinePaymentEnabled: boolean }> {
    exactProviderId([studioId]);
    const read = await this.residencyAdminReader(Date.now() + 8000);
    const studio = await read(`/api/v1/studios/${encodeURIComponent(studioId)}`);
    exactProviderId([studio.id], studioId);
    const organization = providerObject(studio.organization);
    const organizationId = exactProviderId([organization.id]);
    if (organization.currency !== 'RUB' || typeof organization.onlinePaymentEnabled !== 'boolean') {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_STUDIO_UNVERIFIED' });
    }
    return { organizationId, onlinePaymentEnabled: organization.onlinePaymentEnabled };
  }

  async readResidency7291Booking(input: {
    clientId: string; exerciseId: string; bookingId: string;
  }): Promise<Record<string, unknown> | undefined> {
    const { clientId, exerciseId, bookingId } = input;
    [clientId, exerciseId, bookingId].forEach(value => exactProviderId([value]));
    const rows = await this.readResidency7291BookingHistory(clientId);
    const booking = rows.get(bookingId);
    if (!booking || booking.id !== bookingId) return undefined;
    const client = this.isRecord(booking.client) ? booking.client : undefined;
    const exercise = this.isRecord(booking.exercise) ? booking.exercise : undefined;
    exactProviderId([client?.id, booking.clientId], clientId);
    exactProviderId([exercise?.id, booking.exerciseId], exerciseId);
    const direction = this.isRecord(booking.exerciseDirection) ? booking.exerciseDirection : undefined;
    const type = this.isRecord(booking.exerciseType) ? booking.exerciseType : undefined;
    return direction?.id === 7291 && type?.id === 839 ? booking : undefined;
  }

  async readResidency7291BookingHistory(clientId: string): Promise<Map<string, Record<string, unknown>>> {
    return this.readClientBookingHistory(clientId);
  }

  async readClientBookingHistory(clientId: string): Promise<Map<string, Record<string, unknown>>> {
    exactProviderId([clientId]);
    const read = await this.residencyAdminReader(Date.now() + 8000);
    return this.residencyPages(read, `/api/v1/clients/${encodeURIComponent(clientId)}/bookings`,
      { includeCanceled: 'true' }, 100, 25, row => exactProviderId([row.id, row.bookingId]));
  }

  /** Bounded, read-only cross-check. Never select a payment by amount or list position. */
  async readFprBookingPayments(clientId: string, studioId: string, tariffId: string, bookingId: string) {
    for (const value of [clientId, studioId, tariffId, bookingId]) exactProviderId([value]);
    const read = await this.residencyAdminReader(Date.now() + 8000);
    const rows = await this.residencyPages(read, '/api/v1/transactions', {
      studioId, clientIds: clientId, productIds: tariffId, sort: 'createDate,DESC'
    }, 100, 5, row => exactProviderId([row.id, row.transactionId]));
    return [...rows.values()].filter(row => {
      if (!Array.isArray(row.products)) residencyFailure('FPR_PAYMENT_PRODUCTS');
      return [row, ...row.products].some((value: unknown) => {
        const product = providerObject(value);
        return [product.bookingId, product.clientBookingId, product.bookingIds, product.paymentBookingIds]
          .flat().includes(bookingId);
      });
    });
  }

  async findResidency7291Transaction(input: {
    clientId: string; studioId: string; bookingId: string; discountReason: string; zero: boolean;
  }): Promise<string | undefined> {
    const { config } = await this.getResolvedSettings();
    if (new URL(config.baseUrl).origin !== 'https://api.vivacrm.ru') return undefined;
    const token = await this.requireAccessToken();
    const matches = new Set<string>();
    const seen = new Set<string>();
    const paymentMethod = input.zero ? 'NO_PAYMENT' : 'SMS';
    const query = new URLSearchParams({ studioId: input.studioId, clientIds: input.clientId,
      productIds: VIVA_RESIDENT_DAY_SERVICE, paymentMethod, size: '100', sort: 'createDate,DESC' });
    let pages: number | undefined;
    let total: number | undefined;
    for (let page = 0; page < 5; page++) {
      query.set('page', String(page));
      const raw = this.unwrapRecord(await this.fetchAdminJson(`/api/v1/transactions?${query}`, token, config.baseUrl));
      if (!raw || !Array.isArray(raw.content) || raw.number !== page || !Number.isSafeInteger(raw.totalPages)
        || !Number.isSafeInteger(raw.totalElements) || Number(raw.totalPages) < 0 || Number(raw.totalPages) > 5
        || raw.content.length > 100 || (page !== 0 && (pages !== raw.totalPages || total !== raw.totalElements))) return undefined;
      pages = Number(raw.totalPages);
      total = Number(raw.totalElements);
      for (const value of raw.content) {
        const row = this.unwrapRecord(value);
        const rowId = this.pickString(row?.id);
        if (!row || !rowId || !/^[A-Za-z0-9._:-]{1,200}$/.test(rowId) || seen.has(rowId)) return undefined;
        seen.add(rowId);
        if (row.discountReason !== input.discountReason) continue;
        if (this.unwrapRecord(row.client)?.id !== input.clientId || row.paymentMethod !== paymentMethod) return undefined;
        const line = Array.isArray(row.products) && row.products.length === 1 ? this.unwrapRecord(row.products[0]) : undefined;
        if (line?.id !== VIVA_RESIDENT_DAY_SERVICE || !Array.isArray(line.paymentBookingIds)
          || line.paymentBookingIds.length !== 1 || line.paymentBookingIds[0] !== input.bookingId
          || (line.clientBookingId !== undefined && line.clientBookingId !== input.bookingId)) return undefined;
        matches.add(rowId);
      }
      if (page + 1 >= pages) return seen.size === total && matches.size === 1 ? [...matches][0] : undefined;
    }
    return undefined;
  }

  async confirmResidencyZeroTransaction(
    transactionId: string, dispatchBeforeMs?: number, beforeResidencyDispatch?: () => Promise<boolean>,
    dispatch?: VivaResidencyZeroDispatch
  ): Promise<void> {
    const trace = dispatch && this.createResidencyZeroTrace(dispatch, 'CONFIRM_TRANSACTION');
    try {
      const { config } = await this.getResolvedSettings();
      if (process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED !== 'true'
        || !/^[A-Za-z0-9._:-]{1,200}$/.test(transactionId)
        || new URL(config.baseUrl).origin !== 'https://api.vivacrm.ru') {
        throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_CONFIRM_UNAVAILABLE' });
      }
      trace?.enter('TOKEN');
      const token = await this.requireAccessToken();
      const confirmTransaction = () => this.fetchAdminJsonWithBody(
        `/api/v2/transactions/${encodeURIComponent(transactionId)}/confirm-payment`,
        token, config.baseUrl, { kkmCommandResponses: [] }, 'error', trace?.onResponse);
      if (dispatch && trace) {
        await this.postResidencyZeroDispatch(dispatch, dispatchBeforeMs, beforeResidencyDispatch, trace, confirmTransaction);
      } else {
        if (beforeResidencyDispatch) await this.assertResidency7291Open(beforeResidencyDispatch);
        this.assertResidency7291DispatchWindow(dispatchBeforeMs);
        await confirmTransaction();
      }
      trace?.ack();
    } catch (error) {
      trace?.fail(error);
      throw error;
    }
  }

  private createResidencyZeroTrace(dispatch: VivaResidencyZeroDispatch, operation: ResidencyZeroOperation) {
    if (!/^[a-f0-9]{64}$/.test(dispatch.attemptId)) throw new BadRequestException('Invalid Residency attempt reference');
    return residencyZeroTrace(this.logger, dispatch.attemptId, operation);
  }

  private async postResidencyZeroDispatch(
    dispatch: VivaResidencyZeroDispatch, dispatchBeforeMs: number | undefined,
    beforeResidencyDispatch: (() => Promise<boolean>) | undefined, trace: ResidencyZeroTrace,
    post: () => Promise<unknown>
  ): Promise<unknown> {
    trace.enter('ADMISSION');
    if (beforeResidencyDispatch) await this.assertResidency7291Open(beforeResidencyDispatch);
    this.assertResidency7291DispatchWindow(dispatchBeforeMs);
    trace.enter('CLAIM');
    if (!await dispatch.claim()) {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_DISPATCH_NOT_CLAIMED' });
    }
    trace.enter('ADMISSION_AFTER_CLAIM');
    try {
      if (beforeResidencyDispatch) await this.assertResidency7291Open(beforeResidencyDispatch);
      this.assertResidency7291DispatchWindow(dispatchBeforeMs);
    } catch (error) {
      await dispatch.recordNotStarted().catch(() => undefined);
      throw error;
    }
    trace.startPost();
    return post();
  }

  private async assertResidency7291Open(beforeResidencyDispatch: () => Promise<boolean>): Promise<void> {
    if (!await beforeResidencyDispatch()) {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_CHECKOUT_DISABLED' });
    }
  }

  private assertResidency7291DispatchWindow(dispatchBeforeMs?: number): void {
    if (dispatchBeforeMs !== undefined && (!Number.isSafeInteger(dispatchBeforeMs) || Date.now() >= dispatchBeforeMs)) {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_PILOT_EXPIRED' });
    }
  }

  async readTournamentCopayTransaction(transactionId: string): Promise<unknown> {
    const { config } = await this.getResolvedSettings();
    if (new URL(config.baseUrl).origin !== 'https://api.vivacrm.ru') {
      throw new ServiceUnavailableException({ code: 'TOURNAMENT_PAYMENT_PROVIDER_UNAVAILABLE' });
    }
    const token = await this.requireAccessToken();
    const response = await fetch(`https://api.vivacrm.ru/api/v1/transactions/${encodeURIComponent(transactionId)}`, {
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: this.buildAbortSignal()
    });
    if (!response.ok) throw new ServiceUnavailableException({ code: 'TOURNAMENT_PAYMENT_PROVIDER_UNAVAILABLE' });
    return response.json();
  }

  private async fetchAdminJson(
    path: string,
    token: string,
    baseUrl: string,
    signal = this.buildAbortSignal()
  ): Promise<unknown> {
    const cleanPath = String(path || '').replace(/^\/+/, '');
    const response = await fetch(new URL(`/${cleanPath}`, `${baseUrl}/`).toString(), {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal
    });

    if (!response.ok) {
      throw new VivaAdminHttpError(response.status, path);
    }

    return response.json().catch(() => null);
  }

  private async fetchAdminJsonWithBody(
    path: string,
    token: string,
    baseUrl: string,
    payload: unknown,
    redirect?: RequestRedirect,
    onResponse?: (status: number, response: Response) => void
  ): Promise<unknown> {
    const cleanPath = String(path || '').replace(/^\/+/, '');
    const response = await fetch(new URL(`/${cleanPath}`, `${baseUrl}/`).toString(), {
      method: 'POST',
      redirect,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload),
      signal: this.buildAbortSignal()
    });
    onResponse?.(response.status, response);
    const responsePayload = await response.json().catch(() => null);

    if (!response.ok) {
      throw new VivaAdminRequestRejectedError(response.status, path);
    }

    return responsePayload;
  }

  private async createOrReuseTournamentEnergyCheckout(input: {
    token: string;
    baseUrl: string;
    clientId: string;
    clientPhone: string;
    studioId: string;
    productId: string;
    paymentMethod: 'SMS';
    amountMinor: number;
    discountAmountMinor: number;
    discountReason: string;
    successUrl?: string;
    failUrl?: string;
  }): Promise<VivaAdminTournamentEnergyCheckoutResult> {
    const reusableTransaction = await this.findReusableTournamentEnergyTransaction(input);
    if (reusableTransaction) {
      const parsed = this.parseAdminTransactionResponse(reusableTransaction);
      return {
        clientId: input.clientId,
        productId: input.productId,
        ...parsed,
        raw: reusableTransaction
      };
    }

    const basePayload = {
      clientPhone: this.formatPhoneForViva(input.clientPhone),
      paymentMethod: input.paymentMethod,
      products: [
        {
          id: input.productId,
          count: 1,
          customAmount: null,
          type: 'SUBSCRIPTION',
          discount: input.discountAmountMinor
        }
      ],
      studioId: input.studioId,
      discountReason: input.discountReason,
      offlineTillId: null,
      deposit: 0
    };
    const payload = {
      ...basePayload,
      ...(input.successUrl ? { successUrl: input.successUrl } : {}),
      ...(input.failUrl ? { failUrl: input.failUrl } : {})
    };
    const responsePayload = await this.fetchAdminJsonWithBody(
      '/api/v1/transactions',
      input.token,
      input.baseUrl,
      payload
    );
    const parsed = this.parseAdminTransactionResponse(responsePayload);
    return {
      clientId: input.clientId,
      productId: input.productId,
      ...parsed,
      raw: responsePayload
    };
  }

  private async findReusableTournamentEnergyTransaction(input: {
    token: string;
    baseUrl: string;
    clientId: string;
    studioId: string;
    productId: string;
    paymentMethod: 'SMS';
    amountMinor: number;
    discountReason: string;
  }): Promise<Record<string, unknown> | null> {
    // Viva keeps expired UNPAID accounting records, so reuse is bounded by the
    // provider deadline and non-terminal card status instead of row existence.
    const query = new URLSearchParams();
    query.set('studioId', input.studioId);
    query.set('status', 'UNPAID');
    query.set('paymentMethod', input.paymentMethod);
    query.append('productIds', input.productId);
    query.append('clientIds', input.clientId);
    query.set('page', '0');
    query.set('size', '20');
    query.append('sort', 'createDate,DESC');

    let payload: unknown;
    try {
      payload = await this.fetchAdminJson(
        `/api/v1/transactions?${query.toString()}`,
        input.token,
        input.baseUrl
      );
    } catch {
      this.logger.warn(
        'Viva active tournament checkout lookup failed; blocking duplicate-sensitive creation'
      );
      throw new ServiceUnavailableException(
        'Не удалось проверить активную оплату Viva. Повторите попытку.'
      );
    }

    const response = this.unwrapRecord(payload);
    if (!response || !Array.isArray(response.content)) {
      this.logger.warn(
        'Viva active tournament checkout lookup returned an invalid response shape'
      );
      throw new ServiceUnavailableException(
        'Не удалось проверить активную оплату Viva. Повторите попытку.'
      );
    }
    const content = response.content;
    const now = Date.now();
    for (const item of content) {
      const transaction = this.unwrapRecord(item);
      if (!transaction) {
        this.logger.warn(
          'Viva active tournament checkout lookup returned an invalid transaction item'
        );
        throw new ServiceUnavailableException(
          'Не удалось проверить активную оплату Viva. Повторите попытку.'
        );
      }
      const status = (this.pickString(transaction.status) ?? '').toUpperCase();
      const paymentMethod = (this.pickString(transaction.paymentMethod) ?? '').toUpperCase();
      const discountReason = this.pickString(transaction.discountReason);
      const transactionClient = this.unwrapRecord(transaction.client);
      const transactionClientId = this.pickString(transactionClient?.id);
      const products = Array.isArray(transaction.products) ? transaction.products : null;
      if (
        !this.pickString(transaction.id)
        || !status
        || !paymentMethod
        || !transactionClientId
        || !products
        || this.readMinorAmount(transaction.toPay) === undefined
      ) {
        this.logger.warn(
          'Viva active tournament checkout lookup returned an invalid transaction item'
        );
        throw new ServiceUnavailableException(
          'Не удалось проверить активную оплату Viva. Повторите попытку.'
        );
      }
      if (
        status !== 'UNPAID'
        || paymentMethod !== input.paymentMethod
        || discountReason !== input.discountReason
      ) {
        continue;
      }

      if (transactionClientId !== input.clientId) {
        continue;
      }

      const hasProduct = products.some((candidate) => {
        const product = this.unwrapRecord(candidate);
        return this.pickString(product?.id) === input.productId;
      });
      if (!hasProduct) {
        continue;
      }

      const parsed = this.parseAdminTransactionResponse(transaction);
      const expiresAt = parsed.paymentExpiresAt
        ? Date.parse(parsed.paymentExpiresAt)
        : Number.NaN;
      if (
        parsed.paid === true
        || parsed.toPayMinor !== input.amountMinor
        || !parsed.paymentUrl
        || !Number.isFinite(expiresAt)
        || expiresAt <= now + TOURNAMENT_CHECKOUT_REUSE_MIN_REMAINING_MS
      ) {
        continue;
      }

      const cardPaymentInfo = this.unwrapRecord(transaction.cardPaymentInfo);
      const cardPaymentStatus = (this.pickString(cardPaymentInfo?.status) ?? '').toUpperCase();
      if (cardPaymentStatus === 'PENDING') {
        return transaction;
      }
      if (['CANCELED', 'CANCELLED', 'EXPIRED', 'FAILED', 'REFUNDED'].includes(cardPaymentStatus)) {
        continue;
      }
      this.logger.warn(
        'Viva active tournament checkout lookup returned an unsupported card payment status'
      );
      throw new ServiceUnavailableException(
        'Не удалось подтвердить статус активной оплаты Viva. Повторите попытку.'
      );
    }

    return null;
  }

  private async requireAccessToken(): Promise<string> {
    const token = await this.resolveAccessToken();
    if (!token) {
      throw new ServiceUnavailableException(
        'Viva CRM admin access is not configured or is temporarily unavailable'
      );
    }
    return token;
  }

  /**
   * LEVEL-02 RC-AUTH: a strict read never mints credentials. Only a configured static
   * token or an already valid cached access token counts as existing authorization;
   * a cold or expired state returns null *before* any token POST is attempted.
   */
  private async resolveExistingAccessToken(): Promise<string | null> {
    const resolved = await this.getResolvedSettings();
    if (resolved.config.staticToken) {
      return resolved.config.staticToken;
    }
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 30_000) {
      return this.tokenCache.value;
    }
    return null;
  }

  private async resolveAccessToken(): Promise<string | null> {
    const resolved = await this.getResolvedSettings();
    if (resolved.config.staticToken) {
      return resolved.config.staticToken;
    }

    const now = Date.now();
    if (this.tokenCache && this.tokenCache.expiresAt > now + 30_000) {
      return this.tokenCache.value;
    }

    if (this.tokenInflight) {
      return this.tokenInflight;
    }

    if (!this.hasDynamicTokenConfig(resolved.config)) {
      if (!this.missingConfigLogged) {
        this.missingConfigLogged = true;
        this.logger.log(
          'Viva CRM token config is empty. Set static token or password grant credentials in env/settings.'
        );
      }
      return null;
    }

    this.tokenInflight = this.fetchAccessToken(resolved.config)
      .catch((error) => {
        this.logger.warn(`Failed to fetch Viva CRM access token: ${this.summarizeLogError(error)}`);
        return null;
      })
      .finally(() => {
        this.tokenInflight = null;
      });

    return this.tokenInflight;
  }

  private async fetchAccessToken(config: VivaAdminSettingsRecord): Promise<string | null> {
    const account = process.env.CUP_PLAYER_LOOKUP_SECRET ? playerAccount(config) : undefined;
    const body = new URLSearchParams();
    body.set('grant_type', 'password');
    body.set('client_id', config.clientId);
    body.set('username', config.username || '');
    body.set('password', config.password || '');

    const dedicated=this.#scheduleStation!=='Zavidovo';
    if (dedicated && config.tokenUrl!=='https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token')
      throw Error('VIVA_SCHEDULE_ORIGIN');
    const response = await fetch(config.tokenUrl, {
      method: 'POST',
      ...(account || dedicated ? { redirect: 'error' as const } : {}),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: body.toString(),
      signal: this.buildAbortSignal()
    });

    if (!response.ok) {
      this.logger.warn(
        `Viva CRM token request failed: ${response.status} ${response.statusText}`
      );
      return null;
    }

    const payload = (await response.json().catch(() => null)) as VivaTokenResponse | null;
    const accessToken = String(payload?.access_token ?? '').trim();
    if (!accessToken) {
      this.logger.warn('Viva CRM token response does not contain access_token');
      return null;
    }

    const expiresInSeconds = this.parseExpiresInSeconds(payload?.expires_in);
    this.tokenCache = {
      playerAccount: account,
      value: accessToken,
      expiresAt: Date.now() + expiresInSeconds * 1000
    };
    return accessToken;
  }

  private async getResolvedSettings(): Promise<{
    config: VivaAdminSettingsRecord;
    source: 'mongo' | 'env' | 'defaults';
  }> {
    const envConfig = this.buildEnvConfig();
    const storedConfig = await this.loadStoredConfig();

    if (storedConfig) {
      return {
        config: {
          key: this.configKey,
          baseUrl: storedConfig.baseUrl || envConfig.baseUrl,
          tokenUrl: storedConfig.tokenUrl || envConfig.tokenUrl,
          clientId: storedConfig.clientId || envConfig.clientId,
          username: storedConfig.username || envConfig.username,
          staticToken: storedConfig.staticToken || envConfig.staticToken,
          password: storedConfig.password || envConfig.password,
          updatedAt: storedConfig.updatedAt,
          updatedBy: storedConfig.updatedBy
        },
        source: 'mongo'
      };
    }

    return {
      config: envConfig,
      source: this.hasEnvConfig() ? 'env' : 'defaults'
    };
  }

  private buildEnvConfig(): VivaAdminSettingsRecord {
    return {
      key: this.configKey,
      baseUrl: this.normalizeBaseUrl(this.envBaseUrlRaw) || 'https://api.vivacrm.ru',
      tokenUrl:
        this.normalizeTokenUrl(this.envTokenUrlRaw) ||
        'https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token',
      clientId: this.normalizeString(this.envClientId) || 'React-auth-dev',
      username: this.normalizeOptional(this.envUsername),
      staticToken: this.normalizeOptional(this.envStaticToken),
      password: this.normalizeOptional(this.envPassword)
    };
  }

  private hasEnvConfig(): boolean {
    return Boolean(
      this.envBaseUrlRaw ||
        this.envStaticToken ||
        this.envTokenUrlRaw ||
        this.envClientId ||
        this.envUsername ||
        this.envPassword
    );
  }

  private async loadStoredConfig(): Promise<VivaAdminSettingsRecord | null> {
    if (!this.db) {
      return null;
    }
    if (this.settingsLoaded) {
      return this.settingsCache;
    }

    const record = await this.settings().findOne(
      { key: this.configKey },
      { projection: { _id: 0 } }
    );
    this.settingsCache = (record as VivaAdminSettingsRecord | null) ?? null;
    this.settingsLoaded = true;
    return this.settingsCache;
  }

  private toSettingsSnapshot(
    config: VivaAdminSettingsRecord,
    source: 'mongo' | 'env' | 'defaults'
  ): VivaAdminSettingsSnapshot {
    return {
      baseUrl: config.baseUrl,
      tokenUrl: config.tokenUrl,
      clientId: config.clientId,
      username: config.username,
      hasStaticToken: Boolean(config.staticToken),
      hasPassword: Boolean(config.password),
      source,
      updatedAt: config.updatedAt,
      updatedBy: config.updatedBy
    };
  }

  private hasDynamicTokenConfig(config: VivaAdminSettingsRecord): boolean {
    return Boolean(config.tokenUrl && config.clientId && config.username && config.password);
  }

  private extractClientRecord(
    payload: VivaClientsSearchResponse | null
  ): Record<string, unknown> | undefined {
    if (!payload || !Array.isArray(payload.content) || payload.content.length === 0) {
      return undefined;
    }

    const candidate = payload.content[0];
    if (!candidate || typeof candidate !== 'object') {
      return undefined;
    }

    return candidate;
  }

  private extractClientId(candidate: Record<string, unknown>): string | undefined {
    return (
      this.pickString(candidate.clientId) ??
      this.pickString(candidate.client_id) ??
      this.pickString(candidate.id) ??
      this.pickString(candidate.uuid)
    );
  }

  private extractClientName(candidate: Record<string, unknown>): string | undefined {
    const directName =
      this.pickString(candidate.name) ??
      this.pickString(candidate.title) ??
      this.pickString(candidate.fullName) ??
      this.pickString(candidate.full_name) ??
      this.pickString(candidate.displayName) ??
      this.pickString(candidate.display_name);
    if (directName) {
      return directName;
    }

    const firstName = this.pickString(candidate.firstName) ?? this.pickString(candidate.first_name);
    const lastName = this.pickString(candidate.lastName) ?? this.pickString(candidate.last_name);
    return [firstName, lastName].filter(Boolean).join(' ') || undefined;
  }

  private extractClientAvatarUrl(candidate: Record<string, unknown>): string | undefined {
    return (
      this.pickString(candidate.photo) ??
      this.pickString(candidate.avatar) ??
      this.pickString(candidate.avatarUrl) ??
      this.pickString(candidate.avatar_url) ??
      this.pickString(candidate.imageUrl) ??
      this.pickString(candidate.image_url) ??
      this.pickString(candidate.photoUrl) ??
      this.pickString(candidate.photo_url)
    );
  }

  private extractClientCustomField(
    client: Record<string, unknown>,
    fieldId: string
  ): VivaAdminClientRatingFieldSnapshot {
    const fieldCollections = [client.customFields, client.custom_fields, client.fields];
    for (const collection of fieldCollections) {
      if (!Array.isArray(collection)) {
        continue;
      }
      for (const candidate of collection) {
        if (!this.isRecord(candidate)) {
          continue;
        }
        const customField = this.isRecord(candidate.customField)
          ? candidate.customField
          : null;
        const compositeId = this.isRecord(candidate.id) ? candidate.id : null;
        const candidateFieldId =
          this.pickString(candidate.id) ??
          this.pickString(candidate.customFieldId) ??
          this.pickString(candidate.custom_field_id) ??
          (compositeId
            ? this.pickString(compositeId.customFieldId) ??
              this.pickString(compositeId.custom_field_id) ??
              this.pickString(compositeId.id)
            : undefined) ??
          (customField
            ? this.pickString(customField.id) ??
              this.pickString(customField.customFieldId)
            : undefined);
        if (candidateFieldId !== fieldId) {
          continue;
        }

        const values = this.normalizeCustomFieldValues(
          candidate.value ?? candidate.values ?? customField?.value
        );
        return { fieldId, values };
      }
    }
    return { fieldId, values: [] };
  }

  private findVivaCheckoutUrl(payload: unknown): string | undefined {
    const exactKeys = new Set([
      'paymenturl',
      'payment_url',
      'paymentlink',
      'payment_link',
      'checkouturl',
      'checkout_url',
      'redirecturl',
      'redirect_url',
      'confirmationurl',
      'confirmation_url',
      'formurl',
      'form_url',
      'payurl',
      'pay_url',
      'url'
    ]);
    return this.findFirstMatchingString(payload, (key, value) => {
      const normalizedKey = key.toLowerCase().replace(/[\s-]+/g, '_');
      if (!/^https?:\/\//i.test(value)) {
        return false;
      }
      if (/(success|fail|return|callback|webhook|cancel)/i.test(normalizedKey)) {
        return false;
      }
      return exactKeys.has(normalizedKey)
        || /(payment|checkout|redirect|confirmation|form|pay).*(url|link)/i.test(key)
        || /(url|link).*(payment|checkout|redirect|confirmation|form|pay)/i.test(key);
    });
  }

  private isVivaTransactionPaid(payload: unknown): boolean {
    const normalized = JSON.stringify(payload ?? {}).toUpperCase();
    return normalized.includes('"PAID"') ||
      normalized.includes('"SUCCEEDED"') ||
      normalized.includes('"SUCCESS"') ||
      normalized.includes('"COMPLETED"');
  }

  private findFirstMatchingString(
    value: unknown,
    matches: (key: string, value: string) => boolean,
    key = '',
    seen = new Set<unknown>()
  ): string | undefined {
    const direct = this.pickString(value);
    if (direct && matches(key, direct)) {
      return direct;
    }

    if (!value || typeof value !== 'object' || seen.has(value)) {
      return undefined;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = this.findFirstMatchingString(item, matches, key, seen);
        if (found) {
          return found;
        }
      }
      return undefined;
    }

    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      const found = this.findFirstMatchingString(childValue, matches, childKey, seen);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  private findFirstMatchingNumber(
    value: unknown,
    matches: (key: string) => boolean,
    key = '',
    seen = new Set<unknown>()
  ): number | undefined {
    const direct = this.readMinorAmount(value);
    if (direct !== undefined && matches(key)) {
      return direct;
    }

    if (!value || typeof value !== 'object' || seen.has(value)) {
      return undefined;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = this.findFirstMatchingNumber(item, matches, key, seen);
        if (found !== undefined) {
          return found;
        }
      }
      return undefined;
    }

    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      const found = this.findFirstMatchingNumber(childValue, matches, childKey, seen);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  private unwrapRecord(payload: unknown): Record<string, unknown> | null {
    if (!this.isRecord(payload)) {
      return null;
    }

    for (const key of ['data', 'result', 'item', 'product', 'transaction']) {
      const nested = payload[key];
      if (this.isRecord(nested)) {
        return nested;
      }
    }

    return payload;
  }

  private unwrapRecords(payload: unknown): Record<string, unknown>[] {
    if (Array.isArray(payload)) {
      return payload.filter(this.isRecord);
    }

    const record = this.isRecord(payload) ? payload : null;
    if (!record) {
      return [];
    }

    const keys = [
      'data',
      'result',
      'items',
      'results',
      'content',
      'records',
      'list',
      'bookings',
      'clients',
      'participants',
      'players',
      'members',
      'visitors',
      'guests',
      'registrations'
    ];

    for (const key of keys) {
      const value = record[key];
      if (Array.isArray(value)) {
        return value.filter(this.isRecord);
      }
      if (this.isRecord(value)) {
        const nestedRecords = this.unwrapRecords(value);
        if (nestedRecords.length > 0) {
          return nestedRecords;
        }
      }
    }

    return [];
  }

  private buildRecordKey(record: Record<string, unknown>): string | undefined {
    const directId =
      this.pickString(record.id) ??
      this.pickString(record.uuid) ??
      this.pickString(record.bookingId) ??
      this.pickString(record.booking_id);
    if (directId) {
      return `id:${directId}`;
    }

    const client = this.isRecord(record.client) ? record.client : null;
    const clientId =
      this.pickString(record.clientId) ??
      this.pickString(record.client_id) ??
      (client
        ? this.pickString(client.id) ??
          this.pickString(client.uuid)
        : undefined);
    if (clientId) {
      return `client:${clientId}`;
    }

    const phone =
      this.normalizePhone(record.phone) ??
      this.normalizePhone(record.clientPhone) ??
      this.normalizePhone(record.client_phone) ??
      (client
        ? this.normalizePhone(client.phone) ??
          this.normalizePhone(client.phoneNumber) ??
          this.normalizePhone(client.phone_number)
        : undefined);
    return phone ? `phone:${phone}` : undefined;
  }

  private buildAbortSignal(timeoutMs = this.requestTimeoutMs): AbortSignal | undefined {
    const abortSignalTimeout = (AbortSignal as typeof AbortSignal & {
      timeout?: (delay: number) => AbortSignal;
    }).timeout;

    return typeof abortSignalTimeout === 'function'
      ? abortSignalTimeout(timeoutMs)
      : undefined;
  }

  private normalizePhone(phone?: unknown): string | undefined {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (!digits) {
      return undefined;
    }
    if (digits.length === 10) {
      return `7${digits}`;
    }
    if (digits.length === 11 && digits.startsWith('8')) {
      return `7${digits.slice(1)}`;
    }
    return digits;
  }

  private buildClientSearchPhoneQueries(normalizedPhone: string): string[] {
    const candidates = new Set<string>();
    if (normalizedPhone.length > 1) {
      candidates.add(`+${normalizedPhone}`);
      candidates.add(normalizedPhone);
      if (normalizedPhone.startsWith('7') && normalizedPhone.length === 11) {
        candidates.add(`8${normalizedPhone.slice(1)}`);
        candidates.add(`+8${normalizedPhone.slice(1)}`);
      }
      candidates.add(normalizedPhone.slice(1));
    } else if (normalizedPhone) {
      candidates.add(normalizedPhone);
    }
    return Array.from(candidates).filter(Boolean);
  }

  private normalizeCustomFieldValues(value: unknown): string[] {
    const values = Array.isArray(value) ? value : [value];
    return values
      .map((item) => {
        if (typeof item !== 'string' && typeof item !== 'number') {
          return '';
        }
        return String(item).trim();
      })
      .filter((item) => item.length > 0);
  }

  private parsePlayerRatingNumeric(value: unknown): number | undefined {
    if (value === null || value === undefined || value === '') {
      return undefined;
    }
    const parsed = Number(String(value).trim().replace(',', '.'));
    return this.normalizePlayerRatingNumeric(parsed);
  }

  private normalizePlayerRatingNumeric(value: unknown): number | undefined {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 7) {
      return undefined;
    }
    return Math.round(parsed * 100_000) / 100_000;
  }

  private formatPlayerRatingNumeric(value: number): string {
    return value
      .toFixed(5)
      .replace(/0+$/, '')
      .replace(/\.$/, '');
  }

  private normalizeBaseUrl(value?: string): string | undefined {
    const normalized = this.normalizeOptional(value);
    return normalized ? normalized.replace(/\/+$/, '') : undefined;
  }

  private normalizeTokenUrl(value?: string): string | undefined {
    return this.normalizeOptional(value);
  }

  private normalizeString(value?: string): string | undefined {
    return this.normalizeOptional(value);
  }

  private normalizeOptional(value?: string): string | undefined {
    const normalized = String(value ?? '').trim();
    return normalized || undefined;
  }

  private pickString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private parseCsvList(value: unknown): string[] {
    const normalized = this.pickString(value);
    if (!normalized) {
      return [];
    }
    return normalized
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  private resolveExerciseCanceledFlag(
    record: Record<string, unknown>,
    rawStatus?: string
  ): boolean {
    if (
      [
        'CANCELED',
        'CANCELLED',
        'DELETED'
      ].includes(this.normalizeStatus(rawStatus))
    ) {
      return true;
    }

    const keys = [
      'canceled',
      'cancelled',
      'isCanceled',
      'isCancelled',
      'deleted',
      'isDeleted'
    ];
    for (const key of keys) {
      const parsed = this.readBooleanFlag(record[key]);
      if (parsed === true) {
        return true;
      }
    }

    return Boolean(
      this.pickString(record.canceledAt) ??
      this.pickString(record.cancelledAt) ??
      this.pickString(record.cancellationDate) ??
      this.pickString(record.cancellationTime)
    );
  }

  private readBooleanFlag(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value === 1) {
        return true;
      }
      if (value === 0) {
        return false;
      }
      return undefined;
    }

    const normalized = this.pickString(value);
    if (!normalized) {
      return undefined;
    }
    const lower = normalized.toLowerCase();
    if (['true', '1', 'yes', 'y', 'on', 'да'].includes(lower)) {
      return true;
    }
    if (['false', '0', 'no', 'n', 'off', 'нет'].includes(lower)) {
      return false;
    }
    return undefined;
  }

  private normalizeStatus(value?: string): string {
    return String(value ?? '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  private readPositiveNumberEnv(name: string, fallback: number): number {
    const raw = Number(process.env[name] ?? '');
    if (!Number.isFinite(raw) || raw <= 0) {
      return fallback;
    }
    return Math.trunc(raw);
  }

  private parseExpiresInSeconds(value: number | string | undefined): number {
    const parsed = Number(value ?? '');
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 5 * 60;
    }
    return Math.max(60, Math.trunc(parsed));
  }

  private settings(): Collection<VivaAdminSettingsRecord> {
    return this.requireDb().collection<VivaAdminSettingsRecord>(this.collectionName);
  }

  private requireDb(): Db {
    if (!this.db) {
      throw new Error('MongoDB Viva settings persistence is not enabled');
    }
    return this.db;
  }

  private async ensureIndexes(): Promise<void> {
    await ensureMongoIndex(this.settings(), { key: 1 }, { unique: true });
  }

  private async safeCloseClient(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      await this.client.close();
    } catch (_error) {
      // ignore
    } finally {
      this.client = undefined;
      this.db = undefined;
    }
  }
}
