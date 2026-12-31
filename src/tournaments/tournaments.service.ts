import { moscowDate, openRegistration } from './home-events';
import { fprEventDigest } from './residency-fpr-v5';
import { LocalOperation, commandInput, commandIdentity, digest, object, uuid, assertLocalOnly, operations, operationView, LOCAL_OPERATION_LIMIT } from './tournament-local-operation.contract';
import {
  TRUSTED_TOURNAMENT_CLIENT, TournamentGenderDecision, TournamentAdmissionRule,
  type VivaTournamentMechanicsRoster, type TournamentMechanicsRosterView
} from './tournaments.types';
import { PrepareTournamentOwnerDto } from './dto/prepare-tournament-owner.dto';
import {
  PlayerLevelEvidence,
  TournamentLevelAdmissionMode,
  TournamentLevelAdmissionReport,
  TournamentLevelDecision,
  TournamentLevelRuleInput,
  describeTournamentLevelRule,
  evaluateTournamentLevelAdmission,
  isTournamentLevelRestricted,
  readTournamentLevelAdmissionMode
} from './tournament-level-admission';
import {
  parseTournamentServerBookingPrice,
  type TournamentServerBookingAdmission
} from './tournament-server-booking';
import { TournamentOwnerPreparation, TournamentOwnerPreparationReason } from './tournaments.types';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from 'crypto';
import type { JsonWebKey } from 'crypto';
import { RequestUser } from '../common/rbac/request-user.interface';
import { getStationScopeForPermission, hasAdminPermission } from '../common/rbac/permissions';
import { CommunitiesService } from '../communities/communities.service';
import { CommunityFeedItem } from '../communities/communities.types';
import { GamesService } from '../games/games.service';
import { LkPadelHubClientService } from '../integrations/lk-padelhub/lk-padelhub-client.service';
import { LkIdentityService } from '../lk-identity/lk-identity.service';
import type { LkIdentityActor } from '../lk-identity/lk-identity.types';
import { PlayerRatingsService } from '../player-ratings/player-ratings.service';
import {
  VivaAdminService,
  VivaAdminTournamentEnergyCheckoutResult,
  VivaExerciseStatusSnapshot
} from '../integrations/viva/viva-admin.service';
import {
  VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS,
  VivaTournamentSnapshotDiagnostics,
  VivaTournamentSnapshotDayRefreshResult,
  VivaTournamentSnapshotDayRevalidationResult,
  VivaTournamentSnapshotRangeRefreshResult,
  VivaTournamentSnapshotRefreshResult,
  VivaTournamentSnapshotService
} from '../integrations/viva/viva-tournament-snapshot.service';
import { VivaTournamentsService } from '../integrations/viva/viva-tournaments.service';
import {
  AmericanoRatingSimulationResult,
  AmericanoSimulateRatingInput
} from './americano-rating.types';
import { AmericanoRatingSimulationService } from './americano-rating-simulation.service';
import {
  AmericanoGeneratorConfig,
  AmericanoGenerateScheduleInput,
  AmericanoPenaltyWeights,
  AmericanoScheduleResult
} from './americano-schedule.types';
import { AmericanoScheduleService } from './americano-schedule.service';
import {
  CreateCustomTournamentMutation,
  TournamentsPersistenceService,
  UpdateCustomTournamentMutation
} from './tournaments-persistence.service';
import {
  CustomTournament,
  Tournament,
  TournamentAcceptedSubscriptionRule,
  TournamentActor,
  TournamentAccessCheckResponse,
  TournamentBookingConfig,
  TournamentClientSubscription,
  TournamentGender,
  TournamentJoinFlowResponse,
  TournamentJoinPaymentState,
  TournamentListSnapshotResponse,
  TournamentMechanics,
  TournamentMechanicsAccessResponse,
  TournamentParticipant,
  TournamentPaymentStatus,
  TournamentPricePopover,
  TournamentPricingSnapshotStatus,
  TournamentPurchaseOption,
  TournamentPublicClientProfile,
  TournamentPublicDirectoryResponse,
  TournamentCustomEnergyCheckoutResponse,
  TournamentResultsView,
  TournamentSummerSubscriptionOffer,
  TournamentPublicView,
  TournamentRegistrationResponse,
  TournamentStatus
} from './tournaments.types';

interface RegistrationInput {
  trustedIdentity?: object;
  clientId?: string;
  name: string;
  phone: string;
  levelLabel?: string;
  gender?: TournamentGender;
  notes?: string;
  selectedSubscriptionId?: string;
  selectedPurchaseOptionId?: string;
  purchaseConfirmed?: boolean;
  subscriptions?: TournamentClientSubscription[];
  vivaAuthorizationHeader?: string;
}

interface JoinPurchaseTransactionInput extends RegistrationInput {
  successUrl: string;
  failUrl: string;
}

interface CustomEnergyCheckoutInput {
  body?: Record<string, unknown>;
  authorizationHeader?: string;
  authSourceHeader?: string;
  tenantKeyHeader?: string;
}

type TournamentActorIdentity = { clientId?: string; phone: string; tenantKey?: string };
type ConfirmedTournamentActor = LkIdentityActor & { clientId: string };

interface LkCheckoutAuthProfile {
  clientId?: string;
  userInfoClientId?: string;
  phone: string;
  name?: string;
  tenantKey?: string;
}

interface LkJwtParts {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

type LkJwksKey = JsonWebKey & {
  kid?: string;
  alg?: string;
  use?: string;
};

interface VivaJoinTransactionResponse {
  transactionId?: string;
  checkoutUrl?: string;
  amountMinor?: number;
  paymentExpiresAt?: string;
}

type VivaJoinTransactionCreationResult =
  | { outcome: 'CREATED'; transaction: VivaJoinTransactionResponse }
  | {
      outcome: 'UNKNOWN';
      reasonCode: 'TRANSPORT_ERROR' | 'PROVIDER_4XX_UNKNOWN' | 'PROVIDER_5XX';
    };

interface VivaJoinBookingResponse {
  bookingId?: string;
}

interface VivaTransactionVerification {
  status: 'PAID' | 'UNPAID' | 'UNKNOWN';
  evidence?: {
    operationId: string;
    status: 'PAID';
    verifiedAt: string;
  };
}

interface PendingJoinPayment {
  /** Stable local logical attempt identity. Legacy rows use the provider transaction id here. */
  transactionId: string;
  providerTransactionId?: string;
  ownerSubscription?: boolean;
  residency7291?: true;
  copayBookingId?: string;
  state?:
    | 'PROVIDER_CREATE_PENDING'
    | 'PROVIDER_RESULT_UNKNOWN'
    | 'PENDING_PAYMENT'
    | 'BOOKING_CREATION_IN_PROGRESS'
    | 'PAID_PENDING_FINALIZATION'
    | 'EXPIRED'
    | 'FAILED';
  operationType?: 'TRANSACTION' | 'SUBSCRIPTION_BOOKING';
  clientId?: string;
  providerBookingId?: string;
  bookingClaimId?: string;
  bookingClaimExpiresAt?: string;
  providerCreateAttemptedAt?: string;
  failedAt?: string;
  failureCode?: string;
  phone: string;
  name?: string;
  avatarUrl?: string | null;
  levelLabel?: string;
  notes?: string;
  selectedPurchaseOptionId?: string;
  purchaseOptionSnapshot?: TournamentPurchaseOption;
  productType?: 'SERVICE' | 'SUBSCRIPTION';
  exerciseId?: string;
  studioId?: string;
  widgetId?: string;
  amountMinor?: number;
  currency?: 'RUB';
  checkoutUrl?: string;
  paymentExpiresAt?: string;
  eligibilitySnapshot?: {
    genderDecision?: TournamentGenderDecision;
    decisionId: string;
    playerId: string;
    activityId: string;
    activityType: 'TOURNAMENT';
    playerLevelRank?: number;
    activityMinRank?: number;
    activityMaxRank?: number;
    effectiveMinRank?: number;
    effectiveMaxRank?: number;
    policyVersion: number;
    levelScaleVersion: number;
    result: 'ALLOWED' | 'WARNING';
    reasonCode: 'LEVEL_ALLOWED' | 'LEVEL_NOT_RESTRICTED';
    evaluatedAt: string;
  };
  verifiedPayment?: {
    provider: 'VIVA';
    operationType: 'TRANSACTION' | 'SUBSCRIPTION_BOOKING';
    operationId: string;
    bookingId?: string;
    clientId?: string;
    clientSubscriptionId?: string;
    status: 'PAID' | 'ACTIVE';
    exerciseId: string;
    phone: string;
    amountMinor: number;
    currency: 'RUB';
    verifiedAt: string;
  };
  expiredAt?: string;
  createdAt: string;
}

interface TournamentLevelDescriptor {
  token: string;
  base: string;
  step: number | null;
  label: string;
  rank: number;
  minScore: number;
  maxScore: number;
}

interface PublicDirectoryCacheEntry {
  expiresAt: number;
  payload: TournamentPublicDirectoryResponse;
}

interface TournamentHostingAccessCacheEntry {
  allowed: boolean;
  expiresAt: number;
}

interface TournamentListOptions {
  date?: string;
  from?: string;
  to?: string;
  now?: Date;
  user?: RequestUser;
}

interface TournamentReadModelLookupOptions {
  refreshSourceSnapshot?: boolean;
  markSourceSnapshotUnavailable?: boolean;
  mergeEmbeddedSourceSnapshot?: boolean;
}

interface ParsedVivaTournamentLink {
  originalUrl: string;
  studioId: string;
  exerciseId: string;
  date?: string;
}

const PUBLIC_TOURNAMENTS_LIMIT_DEFAULT = 48;
const PUBLIC_TOURNAMENTS_LIMIT_MAX = 96;
const PUBLIC_TOURNAMENTS_FORWARD_DAYS = 30;
const PUBLIC_SIGNUP_CLOSED_STATUSES = new Set([
  'CANCEL',
  'CANCELED',
  'CANCELLED',
  'CLOSED',
  'FINISHED',
  'ARCHIVED',
  'HIDDEN',
  'DRAFT'
]);
const TOURNAMENT_BASE_LEVELS = ['D', 'D+', 'C', 'C+', 'B', 'B+', 'A'] as const;
const TOURNAMENT_LEVEL_DIVISION_COUNT = 4;
const TOURNAMENT_ENERGY_BASE_AMOUNT = 20000;
const TOURNAMENT_HOSTING_ACCESS_FIELD_ID = 'e17a32f3-65f7-47c5-bda1-33d79932c884';
const TOURNAMENT_HOSTING_ACCESS_VALUE = 'проводит турниры';
const TOURNAMENT_PRICING_SNAPSHOT_VERSION = 1;
const TOURNAMENT_SUMMER_PROMO_LABEL = 'Лето.Падел.Спорт';
const TOURNAMENT_LEVEL_BANDS = [
  { base: 'D', min: 1, max: 2, display: '1.0-2.0' },
  { base: 'D+', min: 2, max: 3, display: '2.0-3.0' },
  { base: 'C', min: 3, max: 3.5, display: '3.0-3.5' },
  { base: 'C+', min: 3.5, max: 4, display: '3.5-4.0' },
  { base: 'B', min: 4, max: 4.7, display: '4.0-4.7' },
  { base: 'B+', min: 4.7, max: 5.5, display: '4.7-5.5' },
  { base: 'A', min: 5.5, max: 7, display: '5.5+' }
] as const;
const TOURNAMENT_LEVEL_LEGACY_ALIASES = [
  { offset: 0.25, aliases: ['BEGINNER', 'НОВИЧ', 'НАЧИН'] },
  { offset: 0.5, aliases: ['MIDDLE', 'INTERMEDIATE', 'MEDIUM', 'СРЕДН'] },
  { offset: 0.75, aliases: ['ADVANCED', 'PRO', 'ПРОДВ'] }
] as const;
const DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS: AmericanoPenaltyWeights = {
  partnerRepeat: 1000,
  partnerImmediateRepeat: 1200,
  opponentRepeat: 150,
  opponentRecentRepeat: 250,
  balance: 100,
  unevenBye: 300,
  consecutiveBye: 700,
  pairInternalImbalance: 30
};

@Injectable()
export class TournamentsService {
  private readonly logger = new Logger(TournamentsService.name);
  private readonly vivaEndUserApiBaseUrl =
    this.normalizeBaseUrl(process.env.VIVA_END_USER_API_BASE_URL)
    || this.normalizeBaseUrl(process.env.VIVA_ADMIN_API_BASE_URL)
    || 'https://api.vivacrm.ru';
  private readonly vivaEndUserWidgetId =
    this.pickString(process.env.VIVA_END_USER_WIDGET_ID) ?? 'iSkq6G';
  private readonly vivaEndUserUserAgent =
    this.pickString(process.env.VIVA_END_USER_USER_AGENT)
    ?? 'PadlHub-LK-Tournament-Refresh/1.0';
  private readonly publicTenantKey =
    this.pickString(process.env.TOURNAMENTS_PUBLIC_TENANT_KEY)
    ?? this.vivaEndUserWidgetId
    ?? 'iSkq6G';
  private readonly lkKeycloakBaseUrl =
    this.normalizeBaseUrl(
      process.env.TOURNAMENTS_PUBLIC_KEYCLOAK_BASE_URL
      ?? process.env.KEYCLOAK_BASE_URL
      ?? process.env.VIVA_KEYCLOAK_BASE_URL
    ) ?? 'https://kc.vivacrm.ru';
  private readonly lkKeycloakRealm =
    this.pickString(process.env.TOURNAMENTS_LK_KEYCLOAK_REALM) ?? 'clients';
  private readonly vivaEndUserRequestTimeoutMs =
    this.readPositiveNumberEnv('VIVA_END_USER_TIMEOUT_MS', 5000);
  private readonly lkAuthRequestTimeoutMs =
    this.readPositiveNumberEnv('TOURNAMENTS_PUBLIC_AUTH_TIMEOUT_MS', 5000);
  private readonly lkJwksCacheTtlMs =
    this.readPositiveNumberEnv('TOURNAMENTS_PUBLIC_JWKS_CACHE_TTL_MS', 10 * 60 * 1000);
  private readonly tournamentHostingAccessCacheTtlMs = this.readPositiveNumberEnv(
    'TOURNAMENTS_HOSTING_ACCESS_CACHE_TTL_MS',
    15_000
  );
  private readonly publicDirectoryCacheTtlMs = this.readPositiveNumberEnv(
    'TOURNAMENTS_PUBLIC_DIRECTORY_CACHE_TTL_MS',
    30000
  );
  private readonly publicDirectoryCache = new Map<string, PublicDirectoryCacheEntry>();
  private readonly publicDirectoryInFlight = new Map<string, Promise<TournamentPublicDirectoryResponse>>();
  private readonly vivaMechanicsRosterCache = new Map<string, VivaTournamentMechanicsRoster>();
  private readonly vivaMechanicsRosterInFlight = new Map<string, Promise<VivaTournamentMechanicsRoster>>();
  private readonly tournamentHostingAccessCache = new Map<
    string,
    TournamentHostingAccessCacheEntry
  >();
  private readonly tournamentHostingAccessInFlight = new Map<string, Promise<boolean>>();
  private readonly missingSourceSkinStatusSyncInFlight = new Set<string>();
  private missingSourceSkinStatusSyncQueue: Promise<void> = Promise.resolve();
  private lkJwksCache: { expiresAt: number; keys: LkJwksKey[] } | null = null;

  constructor(
    private readonly lkPadelHubClient: LkPadelHubClientService,
    private readonly vivaTournamentsService: VivaTournamentsService,
    private readonly gamesService: GamesService,
    private readonly tournamentsPersistence: TournamentsPersistenceService,
    private readonly americanoScheduleService: AmericanoScheduleService,
    private readonly americanoRatingSimulationService: AmericanoRatingSimulationService,
    @Optional() private readonly vivaAdminService?: VivaAdminService,
    @Optional() private readonly communitiesService?: CommunitiesService,
    @Optional() private readonly vivaTournamentSnapshotService?: VivaTournamentSnapshotService,
    @Optional() private readonly lkIdentityService?: LkIdentityService,
    @Optional() private readonly playerRatingsService?: PlayerRatingsService
  ) {}

  /** Nonbinding, integration-only mapping observation. Never calls an admission or provider API. */
  private async localOperationActor(authorization?: string, token?: string) {
    // Default off. A switch does not disable the persistent legacy-writer adoption barriers.
    if (process.env.TOURNAMENT_LOCAL_OPERATIONS_ENABLED !== 'true') throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_DISABLED' });
    if (!this.lkIdentityService) throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_AUTH_UNAVAILABLE' });
    const { actor } = await this.lkIdentityService.verify(authorization, token);
    if (!actor.clientId || !actor.verified || !actor.tenantKey || !/^\d{10,15}$/.test(actor.phoneNorm)) throw new ForbiddenException({ code: 'TOURNAMENT_LOCAL_ACTOR_INVALID' });
    return actor;
  }

  async readLocalTournamentOperation(authorization: string | undefined, token: string | undefined, input: unknown) {
    const actor = await this.localOperationActor(authorization, token);
    if (!object(input) || Object.keys(input).sort().join(',') !== 'operationId,schemaVersion,tournamentId'
      || input.schemaVersion !== 1 || !uuid(input.tournamentId) || !uuid(input.operationId)) throw new BadRequestException({ code: 'TOURNAMENT_LOCAL_INPUT_INVALID' });
    const row = await this.tournamentsPersistence.readLocalParticipationTarget(input.tournamentId);
    if (!row) throw new NotFoundException({ code: 'TOURNAMENT_LOCAL_OPERATION_NOT_FOUND' });
    const actorHash = digest('tournament-local-actor:v1', [actor.tenantKey, actor.clientId]);
    const op = operations(row, actor.tenantKey).find(x => x.operationId === input.operationId && x.actorHash === actorHash);
    if (!op) throw new NotFoundException({ code: 'TOURNAMENT_LOCAL_OPERATION_NOT_FOUND' });
    return operationView(row, op);
  }

  async executeLocalTournamentOperation(authorization: string | undefined, token: string | undefined, key: unknown, input: unknown) {
    const actor = await this.localOperationActor(authorization, token);
    const command = commandInput(input);
    const identity = commandIdentity(actor.tenantKey, actor.clientId!, key, command);
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.tournamentsPersistence.readLocalParticipationTarget(command.tournamentId);
      if (!row) throw new NotFoundException({ code: 'TOURNAMENT_LOCAL_TARGET_NOT_FOUND' });
      const journal = operations(row, actor.tenantKey);
      const previous = journal.find(x => x.keyHash === identity.keyHash);
      if (previous) {
        if (previous.requestHash !== identity.requestHash || previous.operationId !== identity.operationId
          || previous.actorHash !== identity.actorHash) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_KEY_CONFLICT' });
        return operationView(row, previous);
      }
      const activeActorJoins = journal.filter(x => x.outcome === 'REGISTERED' && x.actorHash === identity.actorHash
        && !journal.some(left => left.outcome === 'LEFT' && left.generation === x.generation));
      if (command.action === 'JOIN' && activeActorJoins.some(x => x.phone !== actor.phoneNorm)) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_ACTOR_BINDING_CHANGED' });
      assertLocalOnly(row);
      let receiptPhone = actor.phoneNorm;
      let mappingHash: string; let eligibility: LocalOperation['eligibility'];
      let outcome: LocalOperation['outcome']; let reason: LocalOperation['reason']; let generation: string | null = null;
      let participants = row.participants;
      if (command.action === 'JOIN') {
        if (!['PLANNED','REGISTRATION','RUNNING'].includes(row.status)) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_CLOSED' });
        const prepared = await this.prepareTournamentOwner(authorization, token, { tournamentId: command.tournamentId, date: command.date });
        if (prepared.status !== 'RESOLVED' || prepared.owner !== 'CUP_CUSTOM' || prepared.binding.exerciseId !== null
          || prepared.binding.customTournamentId !== row.id || prepared.binding.customUpdatedAt !== row.updatedAt) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_MAPPING_UNAVAILABLE' });
        mappingHash = prepared.binding.mappingSha256.slice(7);
        if (!/^[a-f0-9]{64}$/.test(mappingHash)) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_MAPPING_UNAVAILABLE' });
        if (!this.playerRatingsService) throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_ELIGIBILITY_UNAVAILABLE' });
        const level = await this.playerRatingsService.resolveCanonicalLevelByIdentity({ clientId: actor.clientId, phone: actor.phoneNorm });
        const access = this.evaluateAccess(row as CustomTournament, level?.levelLabel);
        const admissionRefusals = ['LEVEL_NOT_ALLOWED', 'PLAYER_LEVEL_REQUIRED', 'PLAYER_LEVEL_UNKNOWN', 'ACTIVITY_LEVEL_INVALID'];
        if (!access.ok && !admissionRefusals.includes(access.code)) throw new ServiceUnavailableException({ code: access.code });
        const trusted = this.rememberRegistrationIdentity({ clientId: actor.clientId, phone: actor.phoneNorm });
        const gender = await this.checkGenderAdmission(row as CustomTournament, { ...trusted, trustedIdentity: trusted });
        if (!gender.ok && gender.code === 'TOURNAMENT_RULE_CHANGED') throw new ConflictException({ code: gender.code });
        eligibility = { gender: row.gender, playerGender: gender.ok ? gender.decision.playerGender : null, levelLabel: level?.levelLabel ?? null, accessLevels: [...row.accessLevels], ruleUpdatedAt: row.updatedAt };
        if (!access.ok || !gender.ok) {
          outcome = 'REJECTED'; reason = (!access.ok ? access.code : !gender.ok ? gender.code : 'LEVEL_NOT_ALLOWED') as LocalOperation['reason'];
        } else if (activeActorJoins.length > 0 || [...row.participants, ...row.waitlist].some((p: any) => p.phone === actor.phoneNorm)) {
          outcome = 'REJECTED'; reason = 'MEMBERSHIP_EXISTS';
        } else if (row.participants.length >= row.maxPlayers) {
          // WAITLIST creation and promotion are deliberately outside this owner subset.
          outcome = 'REJECTED'; reason = 'FULL';
        } else {
          outcome = 'REGISTERED'; reason = 'REGISTERED'; generation = identity.operationId;
          participants = [...row.participants, { id: generation, name: actor.name || 'Player', phone: actor.phoneNorm,
            ...(level?.levelLabel ? { levelLabel: level.levelLabel } : {}), gender: gender.decision.playerGender ?? 'MIXED',
            paymentStatus: 'UNPAID', status: 'REGISTERED', registeredAt: new Date().toISOString() }];
        }
      } else {
        const original = journal.find(x => x.operationId === command.originalJoinOperationId && x.actorHash === identity.actorHash
          && x.command.action === 'JOIN' && x.command.date === command.date && x.outcome === 'REGISTERED');
        if (!original) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_ORIGINAL_REQUIRED' });
        mappingHash = original.mappingHash; eligibility = original.eligibility; receiptPhone = original.phone;
        const current = row.participants.filter((p: any) => p.id === original.generation || p.phone === original.phone);
        if (current.length !== 1 || current[0].id !== original.generation || current[0].phone !== original.phone
          || current[0].status !== 'REGISTERED' || current[0].paymentStatus !== 'UNPAID'
          || journal.some(x => x.outcome === 'LEFT' && x.generation === original.generation)) {
          outcome = 'REJECTED'; reason = 'GENERATION_NOT_CURRENT';
        } else {
          outcome = 'LEFT'; reason = 'LEFT'; generation = original.generation;
          participants = row.participants.filter((p: any) => p.id !== original.generation);
        }
      }
      // Reserve one future LEAVE entry for every original JOIN not yet durably left.
      const activeGenerations = journal.filter(x => x.outcome === 'REGISTERED'
        && !journal.some(left => left.outcome === 'LEFT' && left.generation === x.generation)).length;
      const nextActive = activeGenerations + (outcome === 'REGISTERED' ? 1 : outcome === 'LEFT' ? -1 : 0);
      if (journal.length + 1 + nextActive > LOCAL_OPERATION_LIMIT) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_JOURNAL_FULL' });
      const operation: LocalOperation = { schemaVersion: 1, tenantKey: actor.tenantKey, phone: receiptPhone, ...identity,
        command, outcome, reason, generation, mappingHash, eligibility, committedAt: new Date().toISOString(), audit: 'TOURNAMENT_LOCAL_OPERATION_V1' };
      try {
        const changed = await this.tournamentsPersistence.commitLocalParticipation(row, operation, participants);
        if (!changed) continue;
        this.invalidatePublicDirectoryCache();
        return operationView(changed, operation);
      } catch {
        // A lost Mongo ACK is not permission to replace an operation. Only exact primary-majority readback counts.
        const found = await this.tournamentsPersistence.readLocalParticipationTarget(command.tournamentId);
        const committed = found && operations(found, actor.tenantKey).find(x => x.operationId === identity.operationId
          && x.actorHash === identity.actorHash && x.requestHash === identity.requestHash);
        if (found && committed) return operationView(found, committed);
        throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_RESULT_UNKNOWN' });
      }
    }
    throw new ConflictException({ code: 'TOURNAMENT_LOCAL_CONCURRENT_CHANGE' });
  }

  async prepareTournamentOwner(
    authorization: string | undefined,
    integrationToken: string | undefined,
    input: PrepareTournamentOwnerDto
  ): Promise<TournamentOwnerPreparation> {
    if (!this.lkIdentityService) throw new ServiceUnavailableException('LK identity is unavailable');
    // Existing verifier fixes the configured tenant; no client-selected tenant or header identity.
    const { actor } = await this.lkIdentityService.verify(authorization, integrationToken);
    const record = (value: unknown): Record<string, unknown> | null =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null;
    const dateKey = (value: unknown): value is string => typeof value === 'string'
      && /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(value + 'T00:00:00.000Z'))
      && new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value;
    const body = record(input);
    if (!body || Object.keys(body).sort().join(',') !== 'date,tournamentId'
      || typeof body.tournamentId !== 'string' || /[\r\n]/.test(body.tournamentId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.tournamentId)
      || !dateKey(body.date)) {
      throw new BadRequestException({ code: 'TOURNAMENT_OWNER_PREPARATION_INVALID', message: 'Invalid owner preparation input' });
    }
    const now = Date.now();
    const common = { schemaVersion: 1 as const, nonBinding: true as const,
      tournamentId: input.tournamentId, date: input.date, observedAt: new Date(now).toISOString() };
    const unknown = (reason: TournamentOwnerPreparationReason): TournamentOwnerPreparation =>
      ({ ...common, status: 'UNKNOWN', owner: null, binding: null, reason });
    const identifier = (value: unknown): value is string => typeof value === 'string'
      && !/[\r\n]/.test(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value);
    const timestamp = (value: unknown): value is string => typeof value === 'string'
      && dateKey(value.slice(0, 10))
      && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
      && Number.isFinite(Date.parse(value)) && Date.parse(value) <= now;
    const publicId = (id: string): string => {
      const bytes = createHash('sha256').update(`phub-public-tournament-v1:${id}`).digest().subarray(0, 16);
      bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
      const hex = bytes.toString('hex');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
    let observed: Awaited<ReturnType<VivaTournamentSnapshotService['readOwnerPreparationSnapshot']>>;
    let customs: Record<string, unknown>[];
    try {
      observed = await this.vivaTournamentSnapshotService?.readOwnerPreparationSnapshot() ?? null;
      if (!observed) return unknown('SNAPSHOT_UNAVAILABLE');
      customs = await this.tournamentsPersistence.readOwnerPreparationCustomRecords();
    } catch {
      return unknown('READ_UNAVAILABLE');
    }
    const snapshot = record(observed.document);
    const dateFreshness = record(snapshot?.dateLastSuccessfulAt);
    const dayObservedAt = dateFreshness?.[input.date];
    if (!snapshot || !dateKey(snapshot.windowFrom) || !dateKey(snapshot.windowTo)
      || snapshot.windowFrom > input.date || snapshot.windowTo < input.date
      || !timestamp(snapshot.generatedAt) || !timestamp(snapshot.lastSuccessfulAt)
      || !timestamp(dayObservedAt) || Date.parse(dayObservedAt) > Date.parse(snapshot.generatedAt)
      || Date.parse(snapshot.lastSuccessfulAt) > Date.parse(snapshot.generatedAt)
      || !Number.isFinite(observed.freshnessIntervalMs)
      || observed.freshnessIntervalMs < 1000 || observed.freshnessIntervalMs > 300_000) {
      return unknown('DATA_INVALID');
    }
    // Full-window refresh can be partial. Only the explicit successful dated observation counts.
    if (now - Date.parse(dayObservedAt) > observed.freshnessIntervalMs) return unknown('SNAPSHOT_STALE');
    if (!Array.isArray(snapshot.tournaments) || !Array.isArray(customs)
      || snapshot.tournamentsCount !== snapshot.tournaments.length) return unknown('DATA_INVALID');
    if (snapshot.tournaments.length > 10_000 || customs.length > 500) return unknown('READ_LIMIT_EXCEEDED');
    const sources = snapshot.tournaments.map(record);
    if (sources.some((row) => !row || !identifier(row.id))) return unknown('DATA_INVALID');
    const sourceRows = sources as Record<string, unknown>[];
    const validOptionalId = (row: Record<string, unknown>, key: string) =>
      row[key] === undefined || row[key] === null || identifier(row[key]);
    const mappingParentsValid = (row: Record<string, unknown>): boolean => {
      const types = record(row.ownerPreparationMappingTypes);
      return Boolean(types && Object.keys(types).sort().join(',') === 'booking,bookingViva,details,joinFlow,joinFlowViva'
        && ['missing', 'null', 'object'].includes(String(types.details))
        && ['booking', 'bookingViva', 'joinFlow', 'joinFlowViva']
          .every((key) => ['missing', 'object'].includes(String(types[key]))));
    };
    if (sourceRows.some((row) => !validOptionalId(row, 'exerciseId'))
      || sourceRows.some((row) => row.source !== 'VIVA')
      || customs.some((row) => !record(row) || !identifier(row.id) || !mappingParentsValid(row)
        || !validOptionalId(row, 'sourceTournamentId') || !validOptionalId(row, 'exerciseId')
        || typeof row.name !== 'string' || !row.name.trim() || !timestamp(row.updatedAt)
        || !Object.values(TournamentStatus).includes(row.status as TournamentStatus)
        || (row.archived !== undefined && typeof row.archived !== 'boolean')
        || (row.isPublic !== undefined && typeof row.isPublic !== 'boolean')
        || !Array.isArray(row.accessLevels) || row.accessLevels.some((value) => typeof value !== 'string')
        || !['MALE', 'FEMALE', 'MIXED'].includes(String(row.gender))
        || (row.details !== undefined && row.details !== null && !record(row.details)))) return unknown('DATA_INVALID');
    if (new Set(sourceRows.map((row) => row.id)).size !== sourceRows.length
      || new Set(customs.map((row) => row.id)).size !== customs.length) return unknown('MAPPING_AMBIGUOUS');
    const sourceDay = sourceRows.filter((row) => typeof row.startsAt === 'string' && row.startsAt.slice(0, 10) === input.date);
    if (sourceDay.length > 500) return unknown('READ_LIMIT_EXCEEDED');
    const dated = (row: Record<string, unknown>) => this.matchesTournamentListFilters(
      row as unknown as Tournament, { date: input.date, now: new Date(now) });
    const sourceIds = new Set(sourceDay.map((row) => row.id));
    const candidates = [
      ...sourceDay.map((row) => ({ row, source: row })),
      ...customs.filter((row) => row.archived !== true && dated(row)
        && (!row.sourceTournamentId || !sourceIds.has(row.sourceTournamentId)))
        .map((row) => ({ row, source: null as Record<string, unknown> | null }))
    ].filter(({ row }) => publicId(row.id as string) === input.tournamentId);
    if (candidates.length !== 1) return unknown(candidates.length ? 'MAPPING_AMBIGUOUS' : 'TARGET_NOT_FOUND');
    const candidate = candidates[0]!;
    let source = candidate.source;
    const bookingRefs = (row: Record<string, unknown>): unknown[] => {
      const details = record(row.details);
      const values: unknown[] = [];
      for (const container of ['booking', 'joinFlow']) {
        const booking = record(details?.[container]);
        if (details?.[container] !== undefined && !booking) values.push(false);
        const viva = record(booking?.viva);
        if (booking?.viva !== undefined && !viva) values.push(false);
        for (const value of [booking?.vivaExerciseId, booking?.exerciseId, viva?.exerciseId]) {
          if (value !== undefined && value !== null) values.push(value);
        }
      }
      return values;
    };
    if (customs.some((row) => bookingRefs(row).some((value) => !identifier(value)))) return unknown('DATA_INVALID');
    if (!source) {
      const refs = [candidate.row.sourceTournamentId, candidate.row.exerciseId, ...bookingRefs(candidate.row)].filter(identifier);
      const matches = sourceDay.filter((row) => refs.includes(row.id as string) || refs.includes(row.exerciseId as string));
      if (matches.length > 1) return unknown('MAPPING_AMBIGUOUS');
      if (refs.length && matches.length === 0) return unknown('SOURCE_UNAVAILABLE');
      source = matches[0] ?? null;
    }
    if (source && (!identifier(source.exerciseId)
      || sourceRows.filter((row) => row.exerciseId === source!.exerciseId).length !== 1)) {
      return unknown(identifier(source.exerciseId) ? 'MAPPING_AMBIGUOUS' : 'DATA_INVALID');
    }
    const refs = new Set([candidate.row.id, source?.id, source?.exerciseId].filter(identifier));
    const matches = customs.filter((row) => [row.id, row.sourceTournamentId, row.exerciseId, ...bookingRefs(row)]
      .some((value) => identifier(value) && refs.has(value)));
    if (matches.length > 1) return unknown('MAPPING_AMBIGUOUS');
    const custom = matches[0] ?? null;
    if (!source && !custom) return unknown('DATA_INVALID');
    if (custom?.archived === true) return unknown('DATA_INVALID');
    if (custom && source) {
      if (![custom.sourceTournamentId, custom.exerciseId, ...bookingRefs(custom)]
        .some((value) => value === source!.id || value === source!.exerciseId)) return unknown('MAPPING_AMBIGUOUS');
      if ((custom.sourceTournamentId && ![source.id, source.exerciseId].includes(custom.sourceTournamentId))
        || (custom.exerciseId && custom.exerciseId !== source.exerciseId)
        || bookingRefs(custom).some((value) => value !== source!.exerciseId)) return unknown('MAPPING_AMBIGUOUS');
    }
    const visible = (row: Record<string, unknown>) => row.isPublic !== false
      && (row.isPublic === undefined || typeof row.isPublic === 'boolean')
      && (row.rawStatus ?? row.status) === 'REGISTRATION'
      && typeof row.name === 'string' && row.name.trim().length > 0
      && typeof row.maxPlayers === 'number' && Number.isInteger(row.maxPlayers) && row.maxPlayers > 0
      && typeof row.startsAt === 'string' && typeof row.endsAt === 'string'
      && Number.isFinite(Date.parse(row.startsAt)) && Number.isFinite(Date.parse(row.endsAt))
      && Date.parse(row.endsAt) > Date.parse(row.startsAt) && dated(row);
    if ((source && (!visible(source) || typeof source.participantsCount !== 'number'
      || !Number.isFinite(source.participantsCount) || source.participantsCount < 0)) || (custom && !visible(custom))) return unknown('TARGET_NOT_FOUND');
    if (custom && (!timestamp(custom.updatedAt) || !Array.isArray(custom.accessLevels)
      || custom.accessLevels.some((value) => typeof value !== 'string')
      || !['MALE', 'FEMALE', 'MIXED'].includes(String(custom.gender)))) return unknown('DATA_INVALID');
    if (source?.updatedAt !== undefined && !timestamp(source.updatedAt)) return unknown('DATA_INVALID');
    const owner = custom ? 'CUP_CUSTOM' as const : 'VIVA_SOURCE' as const;
    const binding = {
      feedId: candidate.row.id as string,
      exerciseId: source ? source.exerciseId as string : null,
      customTournamentId: custom ? custom.id as string : null,
      customUpdatedAt: custom ? custom.updatedAt as string : null,
      sourceUpdatedAt: source?.updatedAt as string | undefined ?? null,
      snapshotGeneratedAt: snapshot.generatedAt,
      snapshotLastSuccessfulAt: dayObservedAt
    };
    const facts = (row: Record<string, unknown> | null) => row ? [
      row.id, row.sourceTournamentId ?? null, row.exerciseId ?? null,
      row.updatedAt ?? null, row.rawStatus ?? row.status, row.startsAt, row.endsAt,
      row.isPublic ?? null, row.accessLevels ?? null, row.gender ?? null,
      row.maxPlayers, row.tournamentType ?? null, row.exerciseTypeId ?? null,
      bookingRefs(row).sort()
    ] : null;
    const mappingSha256 = 'sha256:' + createHash('sha256')
      .update('tournament-owner-preparation:v1\0')
      .update(JSON.stringify([actor.tenantKey, input.tournamentId, input.date, owner,
        Object.values(binding), facts(source), facts(custom)]))
      .digest('hex');
    return { ...common, status: 'RESOLVED', owner, binding: { ...binding, mappingSha256 }, reason: null };
  }

  private readonly trustedRegistrationIdentities = new WeakMap<object, TournamentActorIdentity & {
    actor?: ConfirmedTournamentActor;
  }>();

  private rememberRegistrationIdentity<T extends TournamentActorIdentity>(client: T, actor?: ConfirmedTournamentActor): T {
    this.trustedRegistrationIdentities.set(client, { clientId: client.clientId, phone: client.phone, tenantKey: client.tenantKey, actor });
    return client;
  }

  private async checkGenderAdmission(tournament: CustomTournament, input: {
    phone?: string; clientId?: string; trustedIdentity?: object; vivaAuthorizationHeader?: string;
  }, checkPlayerGender = true): Promise<{ ok: true; decision: TournamentGenderDecision } | {
    ok: false; code: 'PLAYER_GENDER_REQUIRED' | 'GENDER_NOT_ALLOWED' | 'TOURNAMENT_RULE_CHANGED'; message: string;
  }> {
    const changed = { ok: false as const, code: 'TOURNAMENT_RULE_CHANGED' as const,
      message: 'Правила турнира изменились или не подтверждены. Обновите страницу.' };
    let rule: TournamentAdmissionRule | null;
    try { rule = await this.tournamentsPersistence.readPublicAdmissionRule(tournament.id); }
    catch { return changed; }
    if (!rule || rule.updatedAt !== tournament.updatedAt || rule.gender !== tournament.gender
      || (rule.accessLevels && (JSON.stringify(rule.accessLevels) !== JSON.stringify(tournament.accessLevels)
        || (rule.levelTolerance ?? 0) !== (tournament.levelTolerance ?? 0)))) return changed;
    if (!checkPlayerGender || rule.gender === 'MIXED') return { ok: true, decision: { ...rule,
      playerGender: null, evaluatedAt: new Date().toISOString() } };
    const unknown = { ok: false as const, code: 'PLAYER_GENDER_REQUIRED' as const,
      message: 'Не удалось подтвердить пол в профиле. Укажите его в личном кабинете и повторите запись.' };
    try {
      let identity = input.trustedIdentity && this.trustedRegistrationIdentities.get(input.trustedIdentity);
      if (!identity && input.vivaAuthorizationHeader && this.lkIdentityService) {
        const actor = await this.resolveTournamentActor(input.vivaAuthorizationHeader);
        identity = { clientId: actor.clientId, phone: actor.phoneNorm, tenantKey: actor.tenantKey };
      }
      if (!identity?.clientId || this.normalizePhone(input.phone) !== identity.phone
        || (input.clientId !== undefined && input.clientId !== identity.clientId)
        || !this.vivaAdminService) return unknown;
      const gender = await this.vivaAdminService.readTournamentProfileSex({
        clientId: identity.clientId, phone: identity.phone
      });
      if (!gender) return unknown;
      if (gender !== rule.gender) return { ok: false, code: 'GENDER_NOT_ALLOWED',
        message: rule.gender === 'MALE' ? 'Этот турнир предназначен для мужчин.' : 'Этот турнир предназначен для женщин.' };
      return { ok: true, decision: { ...rule, playerGender: gender, evaluatedAt: new Date().toISOString() } };
    } catch { return unknown; }
  }

  private genderRefusal(tournament: CustomTournament, result: { code: 'PLAYER_GENDER_REQUIRED' | 'GENDER_NOT_ALLOWED' | 'TOURNAMENT_RULE_CHANGED'; message: string }): TournamentRegistrationResponse {
    return { ok: false, ...result, tournamentId: tournament.id, tournamentSlug: tournament.slug };
  }

  async resolveTrustedLkRegistrationClient(
    authorizationHeader?: string
  ): Promise<TournamentActorIdentity & { name: string; levelLabel?: string }> {
    if (!this.lkIdentityService || !this.playerRatingsService) {
      throw new ServiceUnavailableException({
        code: 'TOURNAMENT_ELIGIBILITY_NOT_CONFIGURED',
        message: 'Trusted tournament identity and rating services are unavailable'
      });
    }
    const actor = await this.resolveTournamentActor(authorizationHeader);
    const canonicalLevel = await this.playerRatingsService.resolveCanonicalLevelByIdentity({
      clientId: actor.clientId,
      phone: actor.phoneNorm
    });
    return this.rememberRegistrationIdentity({
      clientId: actor.clientId,
      name: actor.name || actor.phoneNorm,
      phone: actor.phoneNorm,
      tenantKey: actor.tenantKey,
      ...(canonicalLevel ? { levelLabel: canonicalLevel.levelLabel } : {})
    }, actor);
  }

  async resolveCanonicalLkRegistrationClientByVerifiedPhone(input: {
    phone?: string;
    name?: string;
  }): Promise<{ clientId?: string; name: string; phone: string; levelLabel?: string }> {
    if (!this.playerRatingsService) {
      throw new ServiceUnavailableException({
        code: 'TOURNAMENT_ELIGIBILITY_NOT_CONFIGURED',
        message: 'Canonical tournament rating service is unavailable'
      });
    }
    const phone = this.normalizePhone(input.phone);
    if (!phone) {
      throw new UnauthorizedException({
        code: 'TOURNAMENT_VERIFIED_PHONE_REQUIRED',
        message: 'Verified tournament client phone is required'
      });
    }
    const canonicalLevel = await this.playerRatingsService.resolveCanonicalLevelByIdentity({
      phone
    });
    return this.rememberRegistrationIdentity({
      ...(canonicalLevel?.clientId ? { clientId: canonicalLevel.clientId } : {}),
      name: this.pickString(input.name) ?? phone,
      phone,
      ...(canonicalLevel ? { levelLabel: canonicalLevel.levelLabel } : {})
    });
  }

  async generateSchedule(
    input: AmericanoGenerateScheduleInput
  ): Promise<AmericanoScheduleResult> {
    return this.americanoScheduleService.generateSchedule(input);
  }

  async simulateRating(
    input: AmericanoSimulateRatingInput
  ): Promise<AmericanoRatingSimulationResult> {
    return this.americanoRatingSimulationService.simulateRating(input);
  }

  async findAll(options?: TournamentListOptions): Promise<Tournament[]> {
    const sourceTournaments = await this.listSourceTournaments({
      date: options?.date,
      from: options?.from,
      to: options?.to,
      readModelOnly: true
    });
    const customTournaments = await this.listCustomTournamentsSafe();
    return this.assembleList(sourceTournaments, customTournaments, options);
  }

  // Background publication only. Reuse the public list rules but require successful
  // storage reads, fresh coverage and a live source for every linked custom card.
  async homeWindow(dates: readonly string[], now: number) {
    const [snapshot, custom] = await Promise.all([
      this.vivaTournamentSnapshotService?.readHomeSnapshot(),
      this.tournamentsPersistence.listCustomTournaments({ backgroundHome: true })
    ]);
    const validUntil: Record<string, number> = {};
    for (const date of dates) {
      if (!snapshot || date < snapshot.windowFrom || date > snapshot.windowTo) continue;
      const stamp = Date.parse(snapshot.dateLastSuccessfulAt?.[date] ?? snapshot.lastSuccessfulAt);
      if (!Number.isFinite(stamp) || stamp > now + 5000 || stamp + 600000 <= now) continue;
      validUntil[date] = stamp + 600000;
    }
    const rows = (snapshot?.tournaments ?? []).filter(t => t.isPublic !== false &&
      t.status === TournamentStatus.REGISTRATION && openRegistration(t.rawStatus ?? t.status) &&
      t.startsAt && Number.isFinite(Date.parse(t.startsAt)) && validUntil[moscowDate(Date.parse(t.startsAt))])
      .map(t => this.withoutSnapshotLevels(t));
    const ids = new Set(rows.map(t => t.id));
    const visible = custom.filter(t => !t.sourceTournamentId || ids.has(t.sourceTournamentId));
    const items = this.assembleList(rows, visible);
    return { validUntil, items };
  }

  private assembleList(sourceTournaments: Tournament[], customTournaments: CustomTournament[], options?: TournamentListOptions) {
    const customBySourceId = new Map<string, CustomTournament>();
    customTournaments.forEach((tournament) => {
      if (tournament.sourceTournamentId) {
        customBySourceId.set(tournament.sourceTournamentId, tournament);
      }
    });

    const sourceIds = new Set(sourceTournaments.map((item) => item.id));
    const mergedSource = sourceTournaments.map((tournament) =>
      this.enrichSourceTournament(tournament, customBySourceId.get(tournament.id))
    );
    const standaloneCustom = customTournaments
      .filter(
        (tournament) =>
          !tournament.sourceTournamentId
      )
      .filter((tournament) =>
        this.matchesTournamentListFilters(this.toTournamentListItem(tournament), options)
      )
      .map((tournament) => this.toTournamentListItem(tournament));
    const missingLinkedCustom = customTournaments
      .filter((tournament) => {
        const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
        return sourceTournamentId !== undefined && !sourceIds.has(sourceTournamentId);
      })
      .filter((tournament) =>
        this.matchesTournamentListFilters(this.toTournamentListItem(tournament), options)
      )
      .map((tournament) => this.toTournamentListItem(tournament));

    const tournaments = [...mergedSource, ...standaloneCustom, ...missingLinkedCustom]
      .filter((tournament) => this.matchesTournamentListFilters(tournament, options))
      .filter((tournament) => this.isTournamentVisibleForUser(tournament, options?.user))
      .sort((left, right) => {
        const leftStartsAt = Date.parse(left.startsAt ?? '');
        const rightStartsAt = Date.parse(right.startsAt ?? '');
        const leftRank = Number.isFinite(leftStartsAt) ? leftStartsAt : Number.MAX_SAFE_INTEGER;
        const rightRank = Number.isFinite(rightStartsAt)
          ? rightStartsAt
          : Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) {
          return leftRank - rightRank;
        }
        return String(left.name ?? '').localeCompare(String(right.name ?? ''), 'ru');
      })
      .map((tournament) => this.toLkCompatibleTournament(tournament));
    this.recordPricingSnapshotMissingOnList(tournaments);
    return tournaments;
  }

  async findAllWithSnapshotRevalidation(
    options: TournamentListOptions
  ): Promise<TournamentListSnapshotResponse> {
    const date = this.requireManualTournamentRefreshDate(options.date);
    const revalidation: VivaTournamentSnapshotDayRevalidationResult =
      this.vivaTournamentSnapshotService
        ? await this.vivaTournamentSnapshotService.revalidateDateIfStale(
            date,
            'lk_tournament_public_list_revalidation'
          )
        : {
            enabled: false,
            scheduled: false,
            refreshed: false,
            reason: 'disabled',
            date,
            snapshotAvailable: false
          };
    const items = await this.findAll(options);
    const publicItems = items.filter((tournament) =>
      this.isTournamentPublishedForPublicSignupList(tournament)
    );
    const freshness = this.vivaTournamentSnapshotService?.getFreshnessMetadata(date);

    return {
      generatedAt: new Date().toISOString(),
      count: publicItems.length,
      items: publicItems,
      refreshScheduled: revalidation.scheduled,
      refreshCompleted: revalidation.refreshed,
      refreshReason: revalidation.reason,
      ...(freshness
        ? {
            stale: freshness.stale,
            refreshInProgress: freshness.refreshInProgress,
            snapshotAvailable: freshness.snapshotAvailable,
            snapshotRefreshEnabled: revalidation.enabled,
            snapshotReadModelEnabled: freshness.readModelEnabled,
            ...(freshness.snapshotAgeMs !== undefined
              ? { snapshotAgeMs: freshness.snapshotAgeMs }
              : {}),
            ...(freshness.lastSuccessfulAt
              ? { lastSuccessfulAt: freshness.lastSuccessfulAt }
              : {})
          }
        : {
            stale: true,
            refreshInProgress: false,
            snapshotAvailable: false,
            snapshotRefreshEnabled: false,
            snapshotReadModelEnabled: false
          }),
      ...(revalidation.retryAfterMs !== undefined
        ? { retryAfterMs: revalidation.retryAfterMs }
        : {})
    };
  }

  async syncCanceledCustomTournamentsFromViva(options?: {
    now?: Date;
    forwardDays?: number;
  }): Promise<{
    windowStart: string;
    windowEnd: string;
    candidatesCount: number;
    checkedCount: number;
    uniqueSourceCount: number;
    readModelCanceledCandidateCount: number;
    uniqueAdminStatusLookupCount: number;
    adminStatusUnknownCandidateCount: number;
    updatedCount: number;
    sourceNotFoundCount: number;
    sourceNotCanceledCount: number;
  }> {
    const now = options?.now ?? new Date();
    const forwardDays = this.normalizeVivaCancelSyncForwardDays(options?.forwardDays);
    const windowStart = new Date(now.getTime());
    windowStart.setHours(0, 0, 0, 0);
    const windowEnd = new Date(windowStart.getTime());
    windowEnd.setDate(windowEnd.getDate() + forwardDays - 1);
    windowEnd.setHours(23, 59, 59, 999);

    if (!this.tournamentsPersistence.isEnabled()) {
      return {
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
        candidatesCount: 0,
        checkedCount: 0,
        uniqueSourceCount: 0,
        readModelCanceledCandidateCount: 0,
        uniqueAdminStatusLookupCount: 0,
        adminStatusUnknownCandidateCount: 0,
        updatedCount: 0,
        sourceNotFoundCount: 0,
        sourceNotCanceledCount: 0
      };
    }

    const customTournaments = await this.listCustomTournamentsSafe();
    const candidates = customTournaments.filter((tournament) =>
      this.isCandidateForVivaCancelSync(tournament, windowStart, windowEnd)
    );
    const uniqueSourceIds = new Set(
      candidates
        .map((tournament) => this.pickString(tournament.sourceTournamentId))
        .filter((sourceTournamentId): sourceTournamentId is string => Boolean(sourceTournamentId))
    );
    let sourceReadModels: Tournament[] = [];
    try {
      sourceReadModels = await this.listSourceTournaments({ readModelOnly: true });
    } catch (error) {
      this.logger.warn(
        `Failed to load Viva tournament read model for hourly status sync: ${String(error)}`
      );
    }
    const sourceReadModelById = new Map<string, Tournament>();
    sourceReadModels.forEach((sourceTournament) => {
      sourceReadModelById.set(sourceTournament.id, sourceTournament);
      const exerciseId = this.pickString(sourceTournament.exerciseId);
      if (exerciseId) {
        sourceReadModelById.set(exerciseId, sourceTournament);
      }
    });
    const adminCanceledStateBySourceId = new Map<
      string,
      'CANCELED' | 'NOT_CANCELED' | 'UNKNOWN'
    >();

    let checkedCount = 0;
    let readModelCanceledCandidateCount = 0;
    let uniqueAdminStatusLookupCount = 0;
    let adminStatusUnknownCandidateCount = 0;
    let updatedCount = 0;
    let sourceNotFoundCount = 0;
    let sourceNotCanceledCount = 0;

    for (const tournament of candidates) {
      const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
      if (!sourceTournamentId) {
        continue;
      }

      checkedCount += 1;
      const sourceTournament = sourceReadModelById.get(sourceTournamentId) ?? null;
      const readModelCanceled = Boolean(
        sourceTournament && this.isCanceledTournamentStatus(sourceTournament.status)
      );
      if (readModelCanceled) {
        readModelCanceledCandidateCount += 1;
      }

      let adminCanceledState = adminCanceledStateBySourceId.get(sourceTournamentId);
      if (!adminCanceledState) {
        uniqueAdminStatusLookupCount += 1;
        adminCanceledState = await this.resolveSourceCanceledStateFromVivaAdmin(
          sourceTournamentId
        );
        adminCanceledStateBySourceId.set(sourceTournamentId, adminCanceledState);
      }
      const shouldCancel = adminCanceledState === 'CANCELED';

      if (!shouldCancel) {
        if (adminCanceledState === 'UNKNOWN') {
          adminStatusUnknownCandidateCount += 1;
          if (!sourceTournament) {
            sourceNotFoundCount += 1;
          }
          continue;
        }
        sourceNotCanceledCount += 1;
        continue;
      }

      const updatedTournament = await this.tournamentsPersistence.updateCustomTournament(tournament.id, {
        status: TournamentStatus.CANCELED,
        statusReason:
          'Автоотмена Viva sync (hourly): связанный турнир в Viva подтверждённо отменён.',
        statusSource: 'VIVA_SYNC',
        autoStatusChange: true,
        actor: {
          id: 'system:viva-sync-hourly',
          name: 'Viva sync (hourly)'
        }
      });
      if (updatedTournament) {
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      this.invalidatePublicDirectoryCache();
    }

    return {
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      candidatesCount: candidates.length,
      checkedCount,
      uniqueSourceCount: uniqueSourceIds.size,
      readModelCanceledCandidateCount,
      uniqueAdminStatusLookupCount,
      adminStatusUnknownCandidateCount,
      updatedCount,
      sourceNotFoundCount,
      sourceNotCanceledCount
    };
  }

  async findById(id: string, user?: RequestUser): Promise<Tournament> {
    const customTournament = await this.findCustomTournamentByIdReadModelSafe(id);
    if (customTournament) {
      this.ensureTournamentVisibleForUser(customTournament, user);
      return this.toLkCompatibleTournament(
        this.toTournamentListItem(customTournament)
      );
    }

    let sourceTournaments: Tournament[] = [];
    try {
      sourceTournaments = await this.listSourceTournaments({ readModelOnly: true });
    } catch (error) {
      this.logger.warn(
        `Failed to load the persisted Viva tournament snapshot for ${id}: ${String(error)}`
      );
    }
    const tournament = sourceTournaments.find(
      (item) => item.id === id || item.exerciseId === id
    ) ?? null;
    if (!tournament) {
      const linkedCustomByRequestedSourceRef =
        await this.findCustomTournamentBySourceIdReadModelSafe(id, {
          refreshSourceSnapshot: false
        })
        ?? await this.findCustomTournamentByExerciseIdReadModelSafe(id, {
          refreshSourceSnapshot: false
        });
      if (linkedCustomByRequestedSourceRef) {
        this.ensureTournamentVisibleForUser(linkedCustomByRequestedSourceRef, user);
        const persistedSource = this.buildPersistedSourceTournamentReadModel(
          linkedCustomByRequestedSourceRef,
          id
        );
        return this.toLkCompatibleTournament(
          this.enrichSourceTournament(persistedSource, linkedCustomByRequestedSourceRef, {
            sourceParticipantStateAuthoritative: false,
            preserveCustomDetails: true
          })
        );
      }
      throw new ServiceUnavailableException(
        `Persisted tournament snapshot for ${id} is unavailable`
      );
    }
    this.ensureTournamentVisibleForUser(tournament, user);

    const linkedCustom =
      await this.findCustomTournamentBySourceIdReadModelSafe(tournament.id, {
        refreshSourceSnapshot: false,
        mergeEmbeddedSourceSnapshot: false
      })
      ?? (tournament.exerciseId
        ? await this.findCustomTournamentByExerciseIdReadModelSafe(tournament.exerciseId, {
            refreshSourceSnapshot: false,
            mergeEmbeddedSourceSnapshot: false
          })
        : null);
    return this.toLkCompatibleTournament(
      this.enrichSourceTournament(tournament, linkedCustom ?? undefined, {
        sourceParticipantStateAuthoritative: false,
        preserveCustomDetails: true
      })
    );
  }

  async findCustomById(id: string, user?: RequestUser): Promise<CustomTournament> {
    this.ensurePersistenceEnabled();
    const tournament = await this.tournamentsPersistence.findCustomTournamentById(id);
    if (!tournament) {
      throw new NotFoundException(`Custom tournament with id ${id} not found`);
    }
    const hydrated = await this.enrichTournamentVivaProfiles(await this.hydrateCustomTournament(tournament));
    this.ensureTournamentVisibleForUser(hydrated, user);
    const exerciseId = this.resolveRosterExerciseId(tournament);
    if (!exerciseId || this.resolveRosterExerciseId(hydrated) !== exerciseId) return hydrated;
    try {
      const roster = await this.loadVivaMechanicsRoster(tournament, exerciseId, false);
      return { ...hydrated, mechanicsParticipants: (await this.toMechanicsRosterView(tournament, roster, '')).participants };
    } catch {
      const last = await this.tournamentsPersistence.readVivaMechanicsRoster(tournament.id, exerciseId).catch(() => null);
      return {
        ...hydrated, mechanicsRosterStale: true,
        ...(last && this.rosterIncludesSettlements(tournament, last) ? { mechanicsParticipants: (await this.toMechanicsRosterView(tournament, last, '')).participants } : {})
      };
    }
  }

  async getVivaMechanicsRoster(input: {
    exerciseId: string;
    refresh: boolean;
    authorizationHeader?: string;
    tenantKeyHeader?: string;
  }): Promise<TournamentMechanicsRosterView> {
    const exerciseId = input.exerciseId.toLowerCase();
    if (!uuid(exerciseId)) throw new BadRequestException({ code: 'EXERCISE_ID_INVALID' });
    this.assertCheckoutTenant(input.tenantKeyHeader);
    const token = await this.requireTournamentLkAccessToken(input.authorizationHeader);
    const profile = this.toRecord(await this.fetchVivaOwnProfile(token, this.vivaEndUserWidgetId));
    const profileId = this.pickString(profile?.id);
    if (!profileId) throw new ForbiddenException({ code: 'TOURNAMENT_ROSTER_FORBIDDEN' });
    const hasHostingAccess = this.hasTournamentHostingAccess(profile);
    if (input.refresh && !hasHostingAccess) throw new ForbiddenException({ code: 'TOURNAMENT_ROSTER_FORBIDDEN' });
    const target = await this.tournamentsPersistence.findCheckoutTournamentByExerciseId(exerciseId);
    if (!target) {
      const archived = await this.tournamentsPersistence.findCheckoutTournamentByExerciseId(exerciseId, true);
      if (archived) throw new ForbiddenException({ code: 'TOURNAMENT_ROSTER_FORBIDDEN' });
      throw new NotFoundException({ code: 'TOURNAMENT_ROSTER_UNLINKED' });
    }
    const { tournament, mappingChecks, rosterAccessChecks } = target;
    const widgetId = this.resolveBookingConfig(tournament, true).vivaWidgetId;
    if (widgetId && widgetId !== this.vivaEndUserWidgetId) {
      throw new ForbiddenException({ code: 'TOURNAMENT_ROSTER_FORBIDDEN' });
    }
    const trainerId = tournament.trainerId ?? this.pickString(this.getSourceTournamentSnapshot(tournament).trainerId);
    const hasAllowlist = tournament.allowedManagerPhones.length > 0;
    const phone = hasAllowlist ? this.extractLkAuthPhone(profile ?? {}) : undefined;
    const blockedByAllowlist = hasAllowlist && (!phone || !tournament.allowedManagerPhones.includes(phone));
    if ((!hasHostingAccess && profileId !== trainerId)
      || blockedByAllowlist) {
      throw new ForbiddenException({ code: 'TOURNAMENT_ROSTER_FORBIDDEN' });
    }
    if (this.resolveRosterExerciseId(tournament) !== exerciseId) {
      throw new ConflictException({ code: 'TOURNAMENT_ROSTER_BINDING_CHANGED' });
    }
    const cooldownMs = 30_000;
    if (input.refresh) {
      const saved = await this.tournamentsPersistence.readVivaMechanicsRoster(tournament.id, exerciseId);
      const retryAfterMs = saved ? cooldownMs - (Date.now() - Date.parse(saved.fetchedAt)) : 0;
      if (saved && retryAfterMs > 0 && this.rosterIncludesSettlements(tournament, saved)) {
        return { ...await this.toMechanicsRosterView(tournament, saved, profileId), refreshed: false, retryAfterMs };
      }
    }
    const roster = await this.loadVivaMechanicsRoster(tournament, exerciseId, input.refresh);
    if (input.refresh && !await this.tournamentsPersistence.saveVivaMechanicsRoster(
      tournament.id, [...mappingChecks, ...rosterAccessChecks], roster
    )) {
      throw new ConflictException({ code: 'TOURNAMENT_ROSTER_BINDING_CHANGED' });
    }
    const result = await this.toMechanicsRosterView(tournament, roster, profileId);
    return input.refresh ? { ...result, refreshed: true, retryAfterMs: cooldownMs } : result;
  }

  private resolveRosterExerciseId(tournament: CustomTournament): string | null {
    const snapshot = this.getSourceTournamentSnapshot(tournament);
    const source = this.pickString(snapshot.source)?.toUpperCase();
    if (source && source !== 'VIVA') return null;
    const links = ['booking', 'joinFlow'].flatMap(key => {
      const details = this.toRecord(tournament.details?.[key]);
      return [details?.vivaExerciseId, details?.exerciseId, this.toRecord(details?.viva)?.exerciseId];
    });
    const explicitIds = [tournament.exerciseId, snapshot.exerciseId, ...links]
      .map(value => this.pickString(value)?.toLowerCase()).filter(Boolean);
    const id = explicitIds[0] ?? this.pickString(tournament.sourceTournamentId ?? snapshot.id)?.toLowerCase();
    return uuid(id) && explicitIds.every(value => value === id) ? id : null;
  }

  private rosterIncludesSettlements(tournament: CustomTournament, roster: VivaTournamentMechanicsRoster): boolean {
    const paid = this.completedFprBookings(tournament);
    return !(tournament.participants ?? []).some(player => player.id && paid.has(player.id)
      && player.registeredAt && player.registeredAt >= roster.fetchedAt);
  }

  private async loadVivaMechanicsRoster(
    tournament: CustomTournament, exerciseId: string, refresh: boolean
  ): Promise<VivaTournamentMechanicsRoster> {
    const tournamentId = tournament.id;
    const now = Date.now();
    if (!refresh) {
      const cached = this.vivaMechanicsRosterCache.get(exerciseId);
      const saved = await this.tournamentsPersistence.readVivaMechanicsRoster(tournamentId, exerciseId);
      const freshest = cached && (!saved || cached.fetchedAt > saved.fetchedAt) ? cached : saved;
      if (freshest && now - Date.parse(freshest.fetchedAt) < 60_000
        && this.rosterIncludesSettlements(tournament, freshest)) return freshest;
    }
    const active = this.vivaMechanicsRosterInFlight.get(exerciseId);
    if (active) {
      const current = await active;
      if (this.rosterIncludesSettlements(tournament, current)) return current;
      // The old request completed after the seat was confirmed. Coalesce a fresh read.
      const newer = this.vivaMechanicsRosterInFlight.get(exerciseId);
      if (newer) return newer;
    }
    if (!this.vivaAdminService) throw new ServiceUnavailableException({ code: 'VIVA_ROSTER_UNAVAILABLE' });
    if (this.vivaMechanicsRosterInFlight.size >= 12) throw new ServiceUnavailableException({ code: 'VIVA_ROSTER_BUSY' });
    const fetchedAt = new Date().toISOString();
    const run = this.vivaAdminService.readMechanicsParticipants(exerciseId)
      .then(participants => {
        const roster = { exerciseId, fetchedAt, participants };
        if (this.vivaMechanicsRosterCache.size >= 500) {
          const oldest = this.vivaMechanicsRosterCache.keys().next().value;
          if (oldest) this.vivaMechanicsRosterCache.delete(oldest);
        }
        this.vivaMechanicsRosterCache.set(exerciseId, roster);
        return roster;
      })
      .finally(() => this.vivaMechanicsRosterInFlight.delete(exerciseId));
    this.vivaMechanicsRosterInFlight.set(exerciseId, run);
    return run;
  }

  private withRosterPaymentState(
    tournament: CustomTournament, roster: VivaTournamentMechanicsRoster, holds: PendingJoinPayment[]
  ): VivaTournamentMechanicsRoster {
    const pending = holds.filter(payment => payment.ownerSubscription);
    const completedCopays = new Map([...this.completedCopayBookings(tournament), ...this.completedFprBookings(tournament)]);
    const paidBookings = new Set(tournament.participants.flatMap(participant => {
      const bookingId = participant.paymentStatus === 'PAID' && participant.id
        ? completedCopays.get(participant.id) : undefined;
      return bookingId ? [bookingId] : [];
    }));
    return {
      ...roster,
      participants: roster.participants.map(participant => ({
        ...participant,
        paymentStatus: participant.paymentStatus ?? (paidBookings.has(participant.vivaBookingId) ? 'PAID' : undefined),
        confirmationPending: pending.some(payment =>
          payment.clientId?.toLowerCase() === participant.id
          && (!payment.exerciseId || payment.exerciseId.toLowerCase() === roster.exerciseId)
          && (!(payment.copayBookingId ?? payment.providerBookingId)
            || (payment.copayBookingId ?? payment.providerBookingId) === participant.vivaBookingId))
      }))
    };
  }

  private async toMechanicsRosterView(
    tournament: CustomTournament, roster: VivaTournamentMechanicsRoster, profileId: string
  ): Promise<TournamentMechanicsRosterView> {
    const holds = this.getPendingJoinPayments(tournament).filter(payment =>
      this.isCapacityHoldingPendingJoinPayment(payment));
    const source = this.withoutSnapshotLevels(this.withRosterPaymentState(tournament, roster, holds));
    // Refresh only the display label, never the saved booking snapshot or its payment state.
    // Older roster caches may still carry a level extracted from Viva.
    const ids = source.participants.map(participant => participant.id).filter(id => uuid(id));
    const levels = await this.playerRatingsService?.resolveRosterLevels(ids).catch(() => {
      this.logger.warn('CUP roster levels unavailable');
      return undefined;
    });
    const operations = this.toRecord(tournament.details?.booking)?.pendingJoinPayments;
    return {
      ...source,
      participants: source.participants.map(({ vivaBookingId, ...participant }) => {
        const levelLabel = levels?.get(participant.id);
        const display = levelLabel ? { ...participant, levelLabel } : participant;
        const ownedByCheckout = Array.isArray(operations) && operations.some(value => {
          const operation = this.toRecord(value);
          return operation?.providerBookingId === vivaBookingId || operation?.copayBookingId === vivaBookingId
            || this.toRecord(operation?.ownerReceipt)?.bookingId === vivaBookingId;
        });
        const awaitingBookingLink = holds.some(payment =>
          payment.clientId?.toLowerCase() === participant.id
          && (!payment.exerciseId || payment.exerciseId.toLowerCase() === roster.exerciseId)
          && !payment.providerBookingId && !payment.copayBookingId);
        return participant.id === profileId.toLowerCase()
          && !participant.confirmationPending && !ownedByCheckout && !awaitingBookingLink
          ? { ...display, vivaBookingId }
          : display;
      })
    };
  }

  async getResults(id: string, user?: RequestUser): Promise<TournamentResultsView> {
    const requestedId = this.pickString(id);
    if (!requestedId) {
      throw new BadRequestException('Tournament id is required');
    }

    const customTournament = await this.findCustomTournamentByIdSafe(requestedId);
    if (customTournament) {
      this.ensureTournamentVisibleForUser(customTournament, user);
    } else {
      const sourceTournament = await this.findSourceTournamentByIdSafe(requestedId);
      if (sourceTournament) {
        this.ensureTournamentVisibleForUser(sourceTournament, user);
      }
    }
    const sourceTournamentSnapshot = customTournament
      ? this.getSourceTournamentSnapshot(customTournament)
      : {};
    const sourceTournamentId =
      customTournament?.sourceTournamentId ||
      this.pickString(sourceTournamentSnapshot.id) ||
      requestedId;
    const results = await this.gamesService.getTournamentResults(sourceTournamentId, user);

    return {
      ...results,
      tournamentId: requestedId,
      resolvedTournamentId: sourceTournamentId
    };
  }

  async createCustomFromSource(
    sourceTournamentId: string,
    mutation: Partial<CreateCustomTournamentMutation>,
    user?: RequestUser
  ): Promise<CustomTournament> {
    this.ensurePersistenceEnabled();
    const sourceTournament = await this.findSourceTournamentById(sourceTournamentId);
    if (!sourceTournament) {
      throw new NotFoundException(`Source tournament with id ${sourceTournamentId} not found`);
    }
    this.ensureTournamentVisibleForUser(sourceTournament, user, 'tournaments:write');
    return this.createOrUpdateCustomTournamentFromSource(sourceTournament, mutation);
  }

  async createCustomFromVivaLink(
    vivaUrl: string,
    mutation: Partial<CreateCustomTournamentMutation>,
    user?: RequestUser
  ): Promise<CustomTournament> {
    this.ensurePersistenceEnabled();
    const parsedLink = this.parseVivaTournamentLink(vivaUrl);
    const sourceTournamentFromFeed = await this.findSourceTournamentById(parsedLink.exerciseId);
    const sourceTournament = sourceTournamentFromFeed
      ? this.applyVivaLinkFallbackToSourceTournament(sourceTournamentFromFeed, parsedLink)
      : await this.buildFallbackSourceTournamentFromVivaLink(parsedLink);
    this.ensureTournamentVisibleForUser(sourceTournament, user, 'tournaments:write');
    return this.createOrUpdateCustomTournamentFromSource(sourceTournament, mutation);
  }

  /** Applies the existing per-permission station scope to the exact raw CAS preimage. */
  assertOrganizerTargetAccess(row: Record<string, unknown>, user?: RequestUser): void {
    if (!user || user.authSource !== 'token' || !user.id || user.id.length > 200
      || !hasAdminPermission(user.permissions, 'tournaments:write')) {
      throw new ForbiddenException({ code: 'TOURNAMENT_ORGANIZER_FORBIDDEN' });
    }
    const scope = getStationScopeForPermission(user, 'tournaments:write');
    if (scope === null) return;
    const candidates = [row.studioId, row.studioName, row.locationName, row.courtName]
      .filter((v): v is string => typeof v === 'string').map(v => this.normalizeFilterValue(v)).filter(Boolean);
    if (!scope.some(v => candidates.includes(this.normalizeFilterValue(v)))) {
      throw new NotFoundException({ code: 'TOURNAMENT_ORGANIZER_NOT_FOUND' });
    }
  }

  async updateCustom(
    id: string,
    mutation: UpdateCustomTournamentMutation,
    options?: {
      rebuildPricingSnapshot?: boolean;
    },
    user?: RequestUser
  ): Promise<CustomTournament> {
    this.ensurePersistenceEnabled();
    const current = await this.tournamentsPersistence.findCustomTournamentById(id);
    if (!current) {
      throw new NotFoundException(`Custom tournament with id ${id} not found`);
    }
    this.ensureTournamentVisibleForUser(current, user, 'tournaments:write');
    await this.checkRosterAdditions(current, mutation, current.id);
    const updated = await this.tournamentsPersistence.updateCustomTournament(id, mutation,
      mutation.participants !== undefined || mutation.waitlist !== undefined || mutation.maxPlayers !== undefined ? current : undefined);
    if (!updated) {
      throw new NotFoundException(`Custom tournament with id ${id} not found`);
    }
    const snapshotReadyTournament = options?.rebuildPricingSnapshot === true
      ? await this.rebuildPersistedPricingSnapshot(updated)
      : updated;
    const hydrated = await this.hydrateCustomTournament(snapshotReadyTournament);
    this.invalidatePublicDirectoryCache();
    await this.publishTournamentToSelectedCommunities(hydrated, mutation.actor);
    return hydrated;
  }

  async backfillPricingSnapshots(options?: {
    now?: Date;
  }): Promise<{
    windowStart: string;
    candidatesCount: number;
    readyCount: number;
    staleCount: number;
    missingCount: number;
  }> {
    this.ensurePersistenceEnabled();

    const now = options?.now ?? new Date();
    const windowStart = new Date(now.getTime());
    windowStart.setHours(0, 0, 0, 0);

    const tournaments = await this.listCustomTournamentsSafe();
    const candidates = tournaments.filter((tournament) => {
      if (this.isCanceledTournamentStatus(tournament.status)) {
        return false;
      }
      const startsAtTs = Date.parse(tournament.startsAt ?? '');
      return Number.isFinite(startsAtTs) && startsAtTs >= windowStart.getTime();
    });
    const sourceTournamentsById = await this.buildSourceTournamentMapForCustomTournaments(candidates, {
      includeDetailedSource: false
    });

    let readyCount = 0;
    let staleCount = 0;
    let missingCount = 0;

    for (const tournament of candidates) {
      const refreshed = await this.rebuildPersistedPricingSnapshot(tournament, {
        sourceTournament: this.pickString(tournament.sourceTournamentId)
          ? sourceTournamentsById.get(String(tournament.sourceTournamentId))
          : undefined
      });
      const snapshotStatus = this.normalizePricingSnapshotStatus(refreshed.pricingSnapshotStatus);
      if (snapshotStatus === 'READY') {
        readyCount += 1;
      } else if (snapshotStatus === 'STALE') {
        staleCount += 1;
      } else {
        missingCount += 1;
      }
    }

    if (candidates.length > 0) {
      this.invalidatePublicDirectoryCache();
    }

    return {
      windowStart: windowStart.toISOString(),
      candidatesCount: candidates.length,
      readyCount,
      staleCount,
      missingCount
    };
  }

  async getPublicBySlug(slug: string): Promise<TournamentPublicView> {
    this.ensurePersistenceEnabled();
    const tournament = await this.enrichTournamentCanonicalLevels(
      await this.enrichTournamentVivaProfiles(await this.requireCustomBySlug(slug))
    );
    return this.toPublicView(tournament);
  }

  async listPublicDirectory(options?: {
    limit?: number;
    stationIds?: string[];
    includePast?: boolean;
    forwardDays?: number;
    date?: string;
  }): Promise<TournamentPublicDirectoryResponse> {
    this.ensurePersistenceEnabled();
    const limit = this.normalizePublicLimit(options?.limit);
    const stationIds = this.normalizeFilterValues(options?.stationIds);
    const includePast = options?.includePast === true;
    const forwardDays = this.normalizePublicForwardDays(options?.forwardDays);
    const date = this.normalizePublicDate(options?.date);
    const cacheKey = this.buildPublicDirectoryCacheKey({
      limit,
      stationIds,
      includePast,
      forwardDays,
      date
    });
    const cached = this.getCachedPublicDirectory(cacheKey);
    if (cached) {
      return cached;
    }
    const inFlight = this.publicDirectoryInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const responsePromise = this.buildPublicDirectoryResponse({
      cacheKey,
      limit,
      stationIds,
      includePast,
      forwardDays,
      date
    }).then(response => {
      if (this.publicDirectoryInFlight.get(cacheKey) === responsePromise) this.setCachedPublicDirectory(cacheKey, response);
      return response;
    }).finally(() => {
      if (this.publicDirectoryInFlight.get(cacheKey) === responsePromise) this.publicDirectoryInFlight.delete(cacheKey);
    });
    this.publicDirectoryInFlight.set(cacheKey, responsePromise);
    return responsePromise;
  }

  private async buildPublicDirectoryResponse(input: {
    cacheKey: string;
    limit: number;
    stationIds: string[];
    includePast: boolean;
    forwardDays: number;
    date?: string;
  }): Promise<TournamentPublicDirectoryResponse> {
    const tournaments = await this.listCustomTournamentsSafe();

    const candidates = tournaments
      .filter((tournament) =>
        this.matchesPublicTournamentFilters(tournament, {
          stationIds: input.stationIds,
          includePast: input.includePast,
          forwardDays: input.forwardDays,
          date: input.date
        })
      )
      .sort((left, right) => this.comparePublicTournaments(left, right))
      .slice(0, input.limit);
    const sourceTournamentsById = await this.buildSourceTournamentMapForCustomTournaments(candidates, {
      includeDetailedSource: false,
      readModelOnly: true
    });
    const hydrated = await Promise.all(
      candidates.map((tournament) => this.hydrateCustomTournamentFromSourceMap(
        tournament,
        sourceTournamentsById
      ))
    );
    const items = hydrated
      .filter((tournament) => !this.isCanceledTournamentStatus(tournament.status))
      .map((tournament) => this.toPublicView(tournament));

    const response: TournamentPublicDirectoryResponse = {
      generatedAt: new Date().toISOString(),
      count: items.length,
      items,
      ...this.buildPublicDirectorySnapshotMetadata()
    };
    return response;
  }

  getVivaTournamentSnapshotDiagnostics(): VivaTournamentSnapshotDiagnostics | {
    enabled: false;
    reason: string;
  } {
    if (!this.vivaTournamentSnapshotService) {
      return {
        enabled: false,
        reason: 'VivaTournamentSnapshotService is not registered'
      };
    }
    return this.vivaTournamentSnapshotService.getDiagnostics();
  }

  refreshVivaTournamentSnapshotOnAdminOpen(): Promise<VivaTournamentSnapshotRefreshResult> {
    if (!this.vivaTournamentSnapshotService) {
      return Promise.resolve({
        enabled: false,
        refreshed: false,
        reason: 'disabled',
        snapshotAvailable: false
      });
    }

    const freshness = this.vivaTournamentSnapshotService.getFreshnessMetadata();
    return Promise.resolve({
      enabled: freshness.refreshEnabled || freshness.readModelEnabled,
      refreshed: false,
      reason: freshness.snapshotAvailable ? 'fresh' : 'refresh_failed',
      snapshotAvailable: freshness.snapshotAvailable,
      ...(freshness.snapshotAgeMs !== undefined
        ? { snapshotAgeMs: freshness.snapshotAgeMs }
        : {}),
      ...(freshness.lastSuccessfulAt
        ? { lastSuccessfulAt: freshness.lastSuccessfulAt }
        : {})
    });
  }

  async refreshVivaTournamentSnapshotDay(input: {
    date?: unknown;
    authorizationHeader?: string;
    tenantKeyHeader?: string;
  }): Promise<VivaTournamentSnapshotDayRefreshResult> {
    const date = this.requireManualTournamentRefreshDate(input.date);
    this.assertCheckoutTenant(input.tenantKeyHeader);
    await this.assertTournamentHostingAccess(input.authorizationHeader);

    if (!this.vivaTournamentSnapshotService) {
      throw new ServiceUnavailableException('Viva tournament snapshot service is unavailable');
    }

    const result = await this.vivaTournamentSnapshotService.refreshDate(
      date,
      'lk_tournament_mechanics_manual_refresh'
    );
    if (result.refreshed) {
      this.invalidatePublicDirectoryCache();
    }
    return { ...result, tournaments: result.tournaments.map(tournament => this.withoutSnapshotLevels(tournament)) };
  }

  async refreshVivaTournamentSnapshotAdminDay(
    inputDate: unknown,
    user?: RequestUser
  ): Promise<
    Omit<VivaTournamentSnapshotDayRefreshResult, 'tournaments'> & {
      tournamentsCount: number;
    }
  > {
    const date = this.requireManualTournamentRefreshDate(inputDate);
    this.assertGlobalTournamentRefreshAccess(user);
    if (!this.vivaTournamentSnapshotService) {
      throw new ServiceUnavailableException('Viva tournament snapshot service is unavailable');
    }

    const result = await this.vivaTournamentSnapshotService.refreshDate(
      date,
      'admin_tournaments_manual_day_refresh'
    );
    if (result.refreshed) {
      this.invalidatePublicDirectoryCache();
    }
    const { tournaments, ...metadata } = result;
    return {
      ...metadata,
      tournamentsCount: tournaments.length
    };
  }

  async refreshVivaTournamentSnapshotAdminRange(
    inputFrom: unknown,
    inputTo: unknown,
    user?: RequestUser
  ): Promise<VivaTournamentSnapshotRangeRefreshResult> {
    const { from, to } = this.requireManualTournamentRefreshRange(inputFrom, inputTo);
    this.assertGlobalTournamentRefreshAccess(user);
    if (!this.vivaTournamentSnapshotService) {
      throw new ServiceUnavailableException('Viva tournament snapshot service is unavailable');
    }

    const result = await this.vivaTournamentSnapshotService.refreshRange(
      from,
      to,
      'admin_tournaments_manual_range_refresh'
    );
    if (result.refreshed) {
      this.invalidatePublicDirectoryCache();
    }
    return {
      enabled: result.enabled,
      refreshed: result.refreshed,
      reason: result.reason,
      from: result.from,
      to: result.to,
      requestedDays: result.requestedDays,
      refreshedDays: result.refreshedDays,
      failedDays: result.failedDays,
      refreshedDates: [...result.refreshedDates],
      failedDates: [...result.failedDates],
      tournamentsCount: result.tournamentsCount,
      snapshotAvailable: result.snapshotAvailable,
      ...(result.refreshedAt ? { refreshedAt: result.refreshedAt } : {}),
      ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
      ...(result.persisted !== undefined ? { persisted: result.persisted } : {})
    };
  }

  getVivaReferenceCacheDiagnostics(): ReturnType<VivaTournamentsService['getReferenceCacheDiagnostics']> {
    return this.vivaTournamentsService.getReferenceCacheDiagnostics();
  }

  getVivaGovernorDiagnostics(): ReturnType<VivaTournamentsService['getRequestGovernorDiagnostics']> {
    return this.vivaTournamentsService.getRequestGovernorDiagnostics();
  }

  async getPublicJoinFlow(
    slug: string,
    client: TournamentPublicClientProfile,
    options?: {
      requireAuth?: boolean;
    }
  ): Promise<TournamentJoinFlowResponse> {
    this.ensurePersistenceEnabled();
    const stored = await this.requireCustomBySlug(slug);
    this.assertTrustedRegistrationBinding(stored, client[TRUSTED_TOURNAMENT_CLIENT]);
    const tournament = await this.enrichTournamentVivaProfiles(stored);
    const publicTournament = this.toPublicView(tournament);
    const normalizedPhone = this.normalizePhone(client.phone) ?? undefined;
    const normalizedLevel = this.normalizeLevel(client.levelLabel) ?? undefined;
    // v2 compares the unrounded canonical value; LEGACY keeps its historical normalized input.
    const access = this.evaluateAccess(
      tournament,
      this.tournamentLevelMode() === 'LEGACY' ? normalizedLevel : client.levelLabel
    );
    const vivaSubscriptions =
      normalizedPhone && (client.authorized || client.phoneVerified)
        ? await this.fetchVivaBookingSubscriptions(tournament, normalizedPhone)
        : [];
    const normalizedClient: TournamentPublicClientProfile = {
      ...client,
      phone: normalizedPhone,
      phoneVerified: client.phoneVerified === true,
      levelLabel: normalizedLevel,
      onboardingCompleted: Boolean(normalizedLevel),
      subscriptions: this.mergeClientSubscriptions(
        this.normalizeClientSubscriptions(client.subscriptions),
        vivaSubscriptions
      )
    };
    const vivaPurchaseOptions = await this.fetchVivaJoinPurchaseOptions(tournament);
    const payment = this.resolveJoinPayment(
      tournament,
      normalizedClient,
      normalizedLevel,
      vivaPurchaseOptions
    );
    const requireAuth = options?.requireAuth === true;
    const missingFields: Array<'phone' | 'levelLabel'> = [];

    if (requireAuth && !normalizedClient.authorized && !normalizedClient.phoneVerified) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: 'Войдите в личный кабинет, чтобы продолжить запись. После входа вы вернётесь к этому турниру.',
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields: [],
        waitlistAllowed: false,
        payment,
        authRequired: true
      };
    }

    if (!normalizedPhone) {
      missingFields.push('phone');
    }
    const recovering = normalizedPhone && this.findPendingJoinPayment(tournament, normalizedPhone);
    if (recovering) {
      return { ok: false, code: 'PURCHASE_REQUIRED', message: 'Продолжите начатую операцию записи.',
        tournament: publicTournament, client: normalizedClient, access, missingFields: [],
        waitlistAllowed: false, payment: { ...payment, required: true, code: 'PURCHASE_REQUIRED',
          transactionId: recovering.providerTransactionId ?? recovering.transactionId,
          checkoutUrl: recovering.checkoutUrl } };
    }
    const levelRestricted = this.tournamentLevelMode() === 'LEGACY'
      ? tournament.accessLevels.length > 0
      : this.tournamentLevelMode() === 'ENFORCE' && isTournamentLevelRestricted(tournament);
    if (levelRestricted && !normalizedLevel) {
      missingFields.push('levelLabel');
    }

    if (normalizedPhone) {
      const existingParticipant = this.findParticipantByPhone(
        tournament.participants,
        normalizedPhone
      );
      if (existingParticipant) {
        return {
          ok: true,
          code: 'ALREADY_REGISTERED',
          message: 'Вы уже записаны в этот турнир.',
          tournament: publicTournament,
          client: normalizedClient,
          access,
          missingFields: [],
          waitlistAllowed: false,
          payment
        };
      }

      const existingWaitlistParticipant = this.findParticipantByPhone(
        tournament.waitlist,
        normalizedPhone
      );
      if (existingWaitlistParticipant) {
        return {
          ok: true,
          code: 'ALREADY_WAITLISTED',
          message: 'Вы уже находитесь в листе ожидания этого турнира.',
          tournament: publicTournament,
          client: normalizedClient,
          access,
          missingFields: [],
          waitlistAllowed: false,
          payment
        };
      }
    }

    if (!this.findPendingJoinPayment(tournament, normalizedPhone ?? '')) {
      const gender = await this.checkGenderAdmission(tournament, {
        phone: normalizedPhone, clientId: normalizedClient.clientId,
        trustedIdentity: client[TRUSTED_TOURNAMENT_CLIENT]
      });
      if (!gender.ok) return { ok: false, code: gender.code, message: gender.message,
        tournament: publicTournament, client: normalizedClient, access,
        missingFields: [], waitlistAllowed: false, payment };
      const occupied = this.occupiedTournamentSeats(tournament);
      const sourceProvider = this.resolveSourceTournamentProvider(tournament);
      const secureFreeSupported = sourceProvider === 'VIVA' && isTournamentLevelRestricted(tournament) && !!this.vivaAdminService;
      if (gender.decision.gender !== 'MIXED' && !payment.required
        && sourceProvider !== 'NON_VIVA' && !secureFreeSupported
        && occupied < Math.max(2, Number(tournament.maxPlayers || 0) || 8)) {
        return { ok: false, code: 'TOURNAMENT_SECURE_JOIN_REQUIRED',
          message: 'Бесплатная внешняя запись для этого турнира пока недоступна. Нужен защищённый способ участия.',
          tournament: publicTournament, client: normalizedClient, access, missingFields: [], waitlistAllowed: false, payment };
      }
    }

    if (missingFields.includes('phone')) {
      return {
        ok: false,
        code: 'PROFILE_REQUIRED',
        message: 'Чтобы присоединиться к турниру, укажите номер телефона.',
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields,
        waitlistAllowed: false,
        payment
      };
    }

    if (missingFields.includes('levelLabel')) {
      return {
        ok: false,
        code: 'PLAYER_LEVEL_REQUIRED',
        message:
          'Укажите уровень, чтобы присоединиться к турниру.',
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields,
        waitlistAllowed: false,
        payment
      };
    }

    if (!access.ok && access.code === 'LEVEL_NOT_ALLOWED') {
      const levelRangeLabel = this.describeTournamentLevelRange(tournament.accessLevels);
      return {
        ok: false,
        code: 'LEVEL_NOT_ALLOWED',
        message: access.levelDecision
          ? access.levelDecision.message
          : `Турнир для уровня ${levelRangeLabel}. Ваш уровень не соответствует условиям участия.`,
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields: [],
        waitlistAllowed: false,
        payment
      };
    }

    if (!access.ok && (access.code === 'PLAYER_LEVEL_UNKNOWN' || access.code === 'LEVEL_CHECK_UNAVAILABLE'
      || access.code === 'ACTIVITY_LEVEL_INVALID' || access.code === 'PLAYER_LEVEL_REQUIRED')) {
      return {
        ok: false,
        code: access.code,
        message: access.message,
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields: [],
        waitlistAllowed: false,
        payment
      };
    }

    if (payment.required && payment.code === 'PURCHASE_REQUIRED') {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message:
          'Подходящий абонемент не найден. Перейдите к покупке, чтобы завершить запись в турнир.',
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields: [],
        waitlistAllowed: false,
        payment
      };
    }

    if (payment.required && payment.code === 'SUBSCRIPTION_AVAILABLE') {
      return {
        ok: true,
        code: 'SUBSCRIPTION_AVAILABLE',
        message:
          'Найден подходящий абонемент. Его можно списать и сразу подтвердить участие в турнире.',
        tournament: publicTournament,
        client: normalizedClient,
        access,
        missingFields: [],
        waitlistAllowed: false,
        payment
      };
    }

    return {
      ok: true,
      code: 'READY_TO_JOIN',
      message: 'Все данные заполнены. Можно подтвердить участие в турнире.',
      tournament: publicTournament,
      client: normalizedClient,
      access,
      missingFields: [],
      waitlistAllowed: false,
      payment
    };
  }

  async checkPublicAccess(
    slug: string,
    levelLabel?: string
  ): Promise<TournamentAccessCheckResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    return this.evaluateAccess(tournament, levelLabel);
  }

  async registerPublicParticipant(
    slug: string,
    input: RegistrationInput
  ): Promise<TournamentRegistrationResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    const normalizedPhone = this.normalizePhone(input.phone);
    let normalizedLevel = this.normalizeLevel(input.levelLabel) ?? undefined;
    if (!normalizedPhone) {
      return {
        ok: false,
        code: 'PHONE_REQUIRED',
        message: 'Для записи в турнир нужен номер телефона.',
        tournamentSlug: tournament.slug
      };
    }

    this.assertTrustedRegistrationBinding(tournament, input.trustedIdentity);
    const registered = this.findParticipantByPhone(tournament.participants, normalizedPhone);
    if (registered) return { ok: true, code: 'ALREADY_REGISTERED', message: 'Игрок уже записан в турнир.',
      tournamentId: tournament.id, tournamentSlug: tournament.slug, participant: registered };
    const pendingBeforeAdmission = this.findPendingJoinPayment(tournament, normalizedPhone);
    if (pendingBeforeAdmission && input.vivaAuthorizationHeader && this.resolveSourceTournamentProvider(tournament) === 'VIVA') {
      const original = await this.tournamentsPersistence.readTournamentCheckoutOperation(tournament.id, normalizedPhone, {
        transactionId: pendingBeforeAdmission.transactionId
      });
      if (original?.ownerCommand?.kind === 'FREE_BOOKING' && original.state === 'PROVIDER_RESULT_UNKNOWN') {
        const bookingId = this.pickString(original.ownerReceipt?.bookingId);
        if (bookingId) {
          const identity = await this.resolveCheckoutIdentity(String(original.exerciseId), input.vivaAuthorizationHeader, input.trustedIdentity);
          if (identity.tournament.id === tournament.id && identity.actor.clientId === original.clientId
              && identity.actor.phoneNorm === original.phone && identity.tenantKey === original.widgetId
              && identity.studioId === original.studioId
              && await this.tournamentsPersistence.completeTournamentCheckout(tournament.id, original, bookingId, false)) {
            this.invalidatePublicDirectoryCache();
            return { ok: true, code: 'REGISTERED', message: 'Игрок успешно записан в турнир.',
              tournamentId: tournament.id, tournamentSlug: tournament.slug };
          }
        }
        return { ok: false, code: 'BOOKING_FAILED', message: 'Подтверждение записи ожидается. Повторная запись не создана.',
          tournamentId: tournament.id, tournamentSlug: tournament.slug };
      }
    }
    const access = await this.checkFreshTournamentLevel(tournament, input);
    normalizedLevel = access.levelLabel;
    if (!access.ok) {
      return {
        ok: false,
        code: access.code,
        message: access.message,
        tournamentSlug: tournament.slug,
        ...(access.levelDecision ? { levelDecision: access.levelDecision } : {})
      };
    }

    const payment = this.resolveJoinPayment(
      tournament,
      {
        id: normalizedPhone,
        authorized: true,
        authSource: 'headers',
        name: input.name,
        phone: normalizedPhone,
        levelLabel: normalizedLevel,
        onboardingCompleted: Boolean(normalizedLevel),
        subscriptions: this.readClientSubscriptionsFromInput(input)
      },
      normalizedLevel,
      await this.fetchVivaJoinPurchaseOptions(tournament)
    );

    if (payment.required && payment.code === 'PURCHASE_REQUIRED') {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message:
          'Подходящий абонемент не найден. Сначала завершите покупку, затем повторите запись.',
        tournamentSlug: tournament.slug,
        payment
      };
    }

    if (payment.required && payment.code === 'SUBSCRIPTION_AVAILABLE') {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Списание абонемента выполняется только через защищённую join-операцию.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }

    const existingParticipant = tournament.participants.find(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (existingParticipant) {
      return {
        ok: true,
        code: 'ALREADY_REGISTERED',
        message: 'Игрок уже записан в турнир.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: existingParticipant,
        payment
      };
    }

    const existingWaitlistParticipant = tournament.waitlist.find(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (existingWaitlistParticipant) {
      return {
        ok: true,
        code: 'ALREADY_WAITLISTED',
        message: 'Игрок уже находится в листе ожидания.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: existingWaitlistParticipant,
        payment
      };
    }

    const pendingPayment = this.findPendingJoinPayment(tournament, normalizedPhone);
    let pendingFree: Record<string, any> | null = null;
    if (pendingPayment) {
      const original = await this.tournamentsPersistence.readTournamentCheckoutOperation(tournament.id, normalizedPhone, {
        transactionId: pendingPayment.transactionId
      });
      if (original?.ownerCommand?.kind === 'FREE_BOOKING') pendingFree = original;
      else return { ok: false, code: 'BOOKING_FAILED', message: 'Существующая оплата требует продолжения исходной операции.',
        tournamentId: tournament.id, tournamentSlug: tournament.slug };
    }
    const finalAccess = await this.checkFreshTournamentLevel(tournament, input);
    if (!finalAccess.ok) return { ok: false, code: finalAccess.code, message: finalAccess.message,
      tournamentSlug: tournament.slug, levelDecision: finalAccess.levelDecision };
    normalizedLevel = finalAccess.levelLabel;
    const gender = await this.checkGenderAdmission(tournament, input);
    if (!gender.ok) return this.genderRefusal(tournament, gender);

    const participant = await this.enrichTournamentParticipantWithViva({
      name: String(input.name || '').trim() || normalizedPhone,
      phone: normalizedPhone,
      levelLabel: normalizedLevel,
      gender: gender.decision.playerGender ?? 'MIXED',
      paymentStatus: payment.required ? 'PAID' : 'UNPAID',
      status: 'REGISTERED' as const,
      registeredAt: new Date().toISOString(),
      paidAt: payment.required ? new Date().toISOString() : undefined,
      notes: this.composeRegistrationNotes(
        this.pickString(input.notes) ?? undefined,
        payment,
        input.selectedPurchaseOptionId
      )
    });

    const maxPlayers = Math.max(2, Number(tournament.maxPlayers || 0) || 8);
    if (!pendingFree && this.occupiedTournamentSeats(tournament) >= maxPlayers) {
      this.assertTournamentOwnerNewOperationsOpen();
      const nextWaitlist: TournamentParticipant[] = [
        ...tournament.waitlist,
        {
          ...participant,
          status: 'WAITLIST' as const,
          waitlistReason: 'FULL'
        }
      ];
      const appended = await this.tournamentsPersistence.appendPublicWaitlistWithAdmission(
        tournament.id, normalizedPhone, nextWaitlist[nextWaitlist.length - 1], gender.decision
      );
      if (!appended) return this.genderRefusal(tournament, { code: 'TOURNAMENT_RULE_CHANGED', message: 'Состав или правила турнира изменились. Обновите страницу.' });
      this.invalidatePublicDirectoryCache();
      await this.publishTournamentToSelectedCommunities(await this.hydrateCustomTournament(appended));
      return {
        ok: true,
        code: 'WAITLISTED',
        message: 'Свободных мест нет. Игрок добавлен в лист ожидания.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: nextWaitlist[nextWaitlist.length - 1],
        payment
      };
    }

    const sourceProvider = this.resolveSourceTournamentProvider(tournament);
    if (sourceProvider === 'VIVA' && this.vivaAdminService && input.vivaAuthorizationHeader) {
      return this.registerRestrictedFreeViva(tournament, participant, gender.decision, input, pendingFree);
    }
    if (sourceProvider === 'VIVA' || (sourceProvider === 'UNKNOWN'
      && (gender.decision.gender !== 'MIXED' || isTournamentLevelRestricted(tournament)))) {
      return { ok: false, code: 'TOURNAMENT_SECURE_JOIN_REQUIRED', tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        message: 'Для этого турнира нужна защищённая запись. Бесплатная внешняя запись пока недоступна; выберите защищённый способ участия, если он предложен.' };
    }
    this.assertTournamentOwnerNewOperationsOpen();
    if (sourceProvider === 'UNKNOWN') {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Данные источника турнира временно недоступны. Запись не сохранена, чтобы не разойтись с внешней системой.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }

    const appended = await this.tournamentsPersistence.appendPublicParticipantIfCapacity(
      tournament.id,
      normalizedPhone,
      participant, gender.decision
    );
    if (!appended) {
      const current = await this.requireCustomBySlug(tournament.slug);
      const currentParticipant = this.findParticipantByPhone(current.participants, normalizedPhone);
      if (currentParticipant) {
        return {
          ok: true,
          code: 'ALREADY_REGISTERED',
          message: 'Игрок уже записан в турнир.',
          tournamentId: current.id,
          tournamentSlug: current.slug,
          participant: currentParticipant,
          payment
        };
      }
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Состав турнира изменился во время записи. Внешняя запись требует reconciliation, локальное место не было переписано.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }
    this.invalidatePublicDirectoryCache();
    return {
      ok: true,
      code: 'REGISTERED',
      message: 'Игрок успешно записан в турнир.',
      tournamentId: tournament.id,
      tournamentSlug: tournament.slug,
      participant,
      payment
    };
  }

  private async registerRestrictedFreeViva(
    tournament: CustomTournament, participant: TournamentParticipant, rule: TournamentAdmissionRule,
    input: RegistrationInput, original: Record<string, any> | null
  ): Promise<TournamentRegistrationResponse> {
    const auth = input.vivaAuthorizationHeader;
    const response = { tournamentId: tournament.id, tournamentSlug: tournament.slug };
    const pending: TournamentRegistrationResponse = { ...response, ok: false, code: 'BOOKING_FAILED',
      message: 'Подтверждение записи ожидается. Повторная запись не создана.' };
    const exerciseId = this.resolveBookingConfig(tournament, true).vivaExerciseId;
    if (!exerciseId || !this.vivaAdminService || !auth) return pending;
    if (!original) this.assertTournamentOwnerNewOperationsOpen();
    const identity = await this.resolveCheckoutIdentity(exerciseId, auth, input.trustedIdentity);
    const { clientId, phoneNorm } = identity.actor;
    if (identity.tournament.id !== tournament.id || phoneNorm !== participant.phone
      || (input.clientId !== undefined && input.clientId !== clientId)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    const operationId = `tournament-owner:${randomUUID()}`;
    const operation = original ?? {
      transactionId: operationId, phone: phoneNorm, clientId,
      exerciseId, studioId: identity.studioId, widgetId: identity.tenantKey,
      state: 'PROVIDER_CREATE_PENDING', ownerCommand: { kind: 'FREE_BOOKING', version: 1, requestKey: operationId },
      createdAt: new Date().toISOString()
    };
    if (operation.ownerCommand.kind !== 'FREE_BOOKING' || operation.state !== 'PROVIDER_CREATE_PENDING'
        || operation.clientId !== clientId || operation.phone !== phoneNorm || operation.widgetId !== identity.tenantKey
        || operation.exerciseId !== exerciseId || operation.studioId !== identity.studioId) return pending;
    // A valid, complete empty catalog and both stored payment configurations must permit free booking.
    // Read them before creating a hold so catalog outages cannot strand new reservations.
    const details = this.toRecord(identity.tournament.details) ?? {};
    const catalog = await this.fetchVivaJoinPurchaseOptions(identity.tournament, { throwOnError: true });
    if (catalog.length || this.resolveBookingConfig(identity.tournament, true).required
        || this.resolveBookingConfig({ ...identity.tournament, details: { joinFlow: details.joinFlow } }).required) {
      if (original) await this.tournamentsPersistence.rejectTournamentCheckoutPreparation(tournament.id, operation, 'FREE_BOOKING_PAYMENT_RULE_CHANGED');
      return { ...response, ok: false, code: 'PURCHASE_REQUIRED', message: 'Условия турнира требуют оплаты или абонемента.' };
    }
    if (!original && !await this.tournamentsPersistence.reservePublicJoinPayment(tournament.id, operation, rule)) return pending;
    const current = await this.refreshCheckoutIdentity(exerciseId, identity.actor);
    if (current.tournament.id !== tournament.id || current.actor.clientId !== operation.clientId
        || current.actor.phoneNorm !== operation.phone || current.studioId !== operation.studioId
        || current.tenantKey !== operation.widgetId) return pending;
    let currentRule;
    try { currentRule = await this.checkCheckoutAdmission(current, auth); }
    catch (error) {
      // No provider write was attempted. Keep an immutable refusal and release the hold.
      await this.tournamentsPersistence.rejectTournamentCheckoutPreparation(tournament.id, operation, 'FREE_BOOKING_ADMISSION_CHANGED');
      throw error;
    }
    const currentDetails = this.toRecord(current.tournament.details) ?? {};
    if (this.resolveBookingConfig(current.tournament, true).required
        || this.resolveBookingConfig({ ...current.tournament, details: { joinFlow: currentDetails.joinFlow } }).required) {
      await this.tournamentsPersistence.rejectTournamentCheckoutPreparation(tournament.id, operation, 'FREE_BOOKING_PAYMENT_RULE_CHANGED');
      return { ...response, ok: false, code: 'PURCHASE_REQUIRED', message: 'Условия турнира требуют оплаты или абонемента.' };
    }
    if (!await this.tournamentsPersistence.claimTournamentCheckout(tournament.id, operation, currentRule, current.mappingChecks)) return pending;
    const result = await this.vivaAdminService.createExerciseBooking({
      exerciseId, clientId, phone: phoneNorm, forbidRedirect: true
    });
    if (result.outcome !== 'CREATED') return pending;
    if (!await this.tournamentsPersistence.recordFreeTournamentBookingReceipt(tournament.id, operation, result.bookingId)
      || !await this.tournamentsPersistence.completeTournamentCheckout(tournament.id, operation, result.bookingId, false, participant)) return pending;
    this.invalidatePublicDirectoryCache();
    return { ...response, ok: true, code: 'REGISTERED', message: 'Игрок успешно записан в турнир.',
      participant };
  }

  async getPublicRegistrationByTournamentRef(
    tournamentRef: string,
    phone?: string,
    actor?: TournamentActorIdentity
  ): Promise<{
    status: 'NONE' | 'REGISTERED' | 'WAITLIST' | 'PAYMENT_PENDING';
    bookingId?: string;
    residentDayCheckout?: true;
    placeNumber?: number;
    waitlistNumber?: number;
    canRegister: boolean;
    canCancel: boolean;
    message: string;
  }> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomByPublicRefReadModel(tournamentRef);
    if (actor) this.assertTournamentActorBinding(tournament, actor);
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return {
        status: 'NONE',
        canRegister: false,
        canCancel: false,
        message: 'Не удалось определить номер телефона для проверки записи.'
      };
    }

    const pendingCopay = this.getPendingJoinPayments(tournament).find(payment =>
      payment.ownerSubscription && payment.phone === normalizedPhone && payment.copayBookingId
      && this.isCapacityHoldingPendingJoinPayment(payment));
    if (pendingCopay) {
      return { status: 'PAYMENT_PENDING', bookingId: pendingCopay.copayBookingId,
        ...(pendingCopay.residency7291 ? { residentDayCheckout: true as const } : {}),
        canRegister: false, canCancel: true, message: 'Ожидается оплата.' };
    }

    const participantIndex = tournament.participants.findIndex(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (participantIndex >= 0) {
      const copayBookingId = this.completedCopayBookings(tournament).get(tournament.participants[participantIndex].id ?? '');
      return {
        status: 'REGISTERED',
        ...(copayBookingId ? { bookingId: copayBookingId } : {}),
        placeNumber: participantIndex + 1,
        canRegister: false,
        canCancel: true,
        message: 'Игрок уже записан в турнир.'
      };
    }

    const waitlistIndex = tournament.waitlist.findIndex(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (waitlistIndex >= 0) {
      return {
        status: 'WAITLIST',
        waitlistNumber: waitlistIndex + 1,
        canRegister: false,
        canCancel: true,
        message: 'Игрок находится в листе ожидания.'
      };
    }

    if (this.toRecord(tournament.details)?.sourceReadModelUnavailable === true) {
      return {
        status: 'NONE',
        canRegister: false,
        canCancel: false,
        message: 'Данные записи Viva временно недоступны. Повторите попытку позже.'
      };
    }

    if (
      this.pickString(tournament.sourceTournamentId)
      && Object.keys(this.getSourceTournamentSnapshot(tournament)).length === 0
    ) {
      return {
        status: 'NONE',
        canRegister: false,
        canCancel: false,
        message: 'Данные записи Viva временно недоступны. Повторите попытку позже.'
      };
    }

    return {
      status: 'NONE',
      canRegister: true,
      canCancel: false,
      message: 'Игрок пока не записан в турнир.'
    };
  }

  async registerPublicParticipantByTournamentRef(
    tournamentRef: string,
    input: RegistrationInput
  ): Promise<TournamentRegistrationResponse> {
    const tournament = await this.requireCustomByPublicRef(tournamentRef);
    return this.registerPublicParticipant(tournament.slug, input);
  }

  async cancelPublicRegistrationByTournamentRef(
    tournamentRef: string,
    phone?: string,
    actor?: TournamentActorIdentity
  ): Promise<{
    status: 'NONE';
    canRegister: boolean;
    canCancel: false;
    message: string;
  }> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomByPublicRef(tournamentRef);
    if (actor) this.assertTournamentActorBinding(tournament, actor);
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return {
        status: 'NONE',
        canRegister: false,
        canCancel: false,
        message: 'Не удалось определить номер телефона для отмены записи.'
      };
    }

    const nextParticipants = tournament.participants.filter(
      (item) => this.normalizePhone(item.phone) !== normalizedPhone
    );
    const nextWaitlist = tournament.waitlist.filter(
      (item) => this.normalizePhone(item.phone) !== normalizedPhone
    );
    if (
      nextParticipants.length === tournament.participants.length
      && nextWaitlist.length === tournament.waitlist.length
    ) {
      return {
        status: 'NONE',
        canRegister: true,
        canCancel: false,
        message: 'Активная запись на турнир не найдена.'
      };
    }

    await this.updateCustom(tournament.id, {
      participants: nextParticipants,
      waitlist: nextWaitlist
    });

    return {
      status: 'NONE',
      canRegister: true,
      canCancel: false,
      message: 'Запись на турнир отменена.'
    };
  }

  async createCustomEnergyCheckout(
    exerciseId: string,
    input: CustomEnergyCheckoutInput
  ): Promise<TournamentCustomEnergyCheckoutResponse> {
    const routeExerciseId = this.pickString(exerciseId);
    const body = this.toRecord(input.body) ?? {};
    if (!routeExerciseId) {
      throw new BadRequestException('Exercise id is required');
    }

    const tenantKey =
      this.pickString(input.tenantKeyHeader)
      ?? this.pickString(body.tenantKey);
    this.assertCheckoutTenant(tenantKey);

    const authSource =
      this.pickString(input.authSourceHeader)
      ?? this.pickString(body.authProvider);
    if (authSource !== 'lk-keycloak') {
      throw new UnauthorizedException('LK Keycloak auth source is required');
    }

    const payloadExerciseId = this.pickString(body.exerciseId);
    if (payloadExerciseId && payloadExerciseId !== routeExerciseId) {
      throw new BadRequestException('Payload exerciseId does not match route exerciseId');
    }

    const clientRecord = this.toRecord(body.client) ?? {};
    const clientPhone = this.normalizePhone(clientRecord.phone);
    if (!clientPhone) {
      throw new BadRequestException('Client phone is required');
    }

    const authProfile = await this.verifyLkCheckoutAuth({
      authorizationHeader: input.authorizationHeader,
      expectedPhone: clientPhone,
      tenantKey
    });

    const needsVivaProfile = !authProfile.clientId;
    if (needsVivaProfile) {
      const actor = await this.resolveTournamentActor(input.authorizationHeader);
      if (actor.tenantKey !== tenantKey || actor.phoneNorm !== clientPhone
        || (authProfile.userInfoClientId && authProfile.userInfoClientId !== actor.clientId)) {
        throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
      }
      authProfile.clientId = actor.clientId;
    }
    const pricing = this.readCustomEnergyPricing(body);
    const productRecord = this.toRecord(body.product) ?? {};
    this.assertCustomEnergyProduct(productRecord);

    const tournamentPayload = this.toRecord(body.tournament) ?? {};
    this.assertCheckoutExercisePayload(routeExerciseId, tournamentPayload);
    const tournament = await this.resolveCustomTournamentForEnergyCheckout(
      routeExerciseId,
      tournamentPayload
    );
    this.assertTournamentActorBinding(tournament, { clientId: authProfile.clientId, phone: clientPhone, tenantKey });
    const rule = await this.tournamentsPersistence.readPublicAdmissionRule(tournament.id);
    if (!rule || rule.gender !== 'MIXED' || !this.sameAdmissionRule(rule, tournament)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_SECURE_JOIN_REQUIRED',
        message: 'Используйте защищённую запись на странице турнира. Этот способ оплаты недоступен для ограниченного турнира.' });
    }
    const suppliedClientId = this.pickString(clientRecord.id);
    if (!authProfile.clientId || (suppliedClientId && suppliedClientId !== authProfile.clientId)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH', message: 'Не удалось подтвердить игрока.' });
    }
    if (this.tournamentLevelMode() === 'ENFORCE' && (needsVivaProfile || isTournamentLevelRestricted(tournament))) {
      // Level comes only from CUP canonical state for the verified actor; body fields are ignored.
      const levelDecision = this.decideTournamentLevel(
        tournament,
        await this.resolveTournamentAdmissionLevel({ clientId: authProfile.clientId, phone: clientPhone })
      );
      if (!levelDecision.allowed) {
        const unavailable = levelDecision.reasonCode === 'LEVEL_CHECK_UNAVAILABLE';
        const payload = { code: levelDecision.reasonCode, message: levelDecision.message, levelDecision };
        throw unavailable ? new ServiceUnavailableException(payload) : new ForbiddenException(payload);
      }
    }
    const booking = this.resolveBookingConfig(tournament);
    const bookingExerciseId =
      this.pickString(booking.vivaExerciseId)
      ?? this.pickString(tournament.exerciseId)
      ?? this.pickString(tournament.sourceTournamentId);
    if (bookingExerciseId && bookingExerciseId !== routeExerciseId) {
      throw new BadRequestException('Tournament booking exerciseId does not match route exerciseId');
    }

    const studioId =
      this.pickString(body.studioId)
      ?? this.pickString(tournamentPayload.studioId)
      ?? this.pickString(booking.vivaStudioId)
      ?? this.pickString(tournament.studioId);
    if (!studioId) {
      throw new BadRequestException('studioId is required for Viva checkout');
    }
    if (booking.vivaStudioId && booking.vivaStudioId !== studioId) {
      throw new BadRequestException('Payload studioId does not match tournament booking');
    }

    this.assertCustomEnergyPricingMatchesTournament(tournament, pricing);
    const discountReason = this.buildTournamentEnergyDiscountReason(
      tournament,
      tournamentPayload
    );
    const providedDiscountReason = this.pickString(pricing.discountReason);
    if (
      providedDiscountReason &&
      !this.matchesTournamentEnergyDiscountReason(providedDiscountReason, tournament, tournamentPayload)
    ) {
      throw new BadRequestException('Discount reason does not match tournament title/date');
    }

    if (!this.vivaAdminService) {
      throw new InternalServerErrorException('Viva admin service is not configured');
    }

    const returnUrls = this.toRecord(body.returnUrls) ?? {};
    const latestRule = await this.tournamentsPersistence.readPublicAdmissionRule(tournament.id);
    if (!latestRule || !this.sameAdmissionRule(latestRule, rule)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_SECURE_JOIN_REQUIRED', message: 'Правила изменились. Используйте защищённую запись на странице турнира.' });
    }
    this.assertTournamentOwnerNewOperationsOpen();
    const vivaCheckout = await this.vivaAdminService.createTournamentEnergyCheckout({
      clientPhone,
      clientId: authProfile.clientId,
      studioId,
      paymentMethod: 'SMS',
      baseAmountMinor: pricing.baseAmountMinor,
      discountAmountMinor: pricing.discountAmountMinor,
      discountReason,
      productName: this.pickString(productRecord.name) ?? 'Энергия турниры',
      successUrl: this.pickHttpUrl(returnUrls.successUrl),
      failUrl: this.pickHttpUrl(returnUrls.failUrl)
    });

    return this.toCustomEnergyCheckoutResponse({
      exerciseId: routeExerciseId,
      amountMinor: pricing.amountMinor,
      vivaCheckout
    });
  }

  async createPublicJoinPurchaseTransaction(
    slug: string,
    input: JoinPurchaseTransactionInput
  ): Promise<TournamentRegistrationResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    const normalizedPhone = this.normalizePhone(input.phone);
    let normalizedLevel = this.normalizeLevel(input.levelLabel) ?? undefined;
    if (!normalizedPhone) {
      return {
        ok: false,
        code: 'PHONE_REQUIRED',
        message: 'Для покупки участия нужен номер телефона.',
        tournamentSlug: tournament.slug
      };
    }

    this.assertTrustedRegistrationBinding(tournament, input.trustedIdentity);
    const existingPending = this.findPendingJoinPayment(tournament, normalizedPhone);
    if (existingPending) {
      const payment: TournamentJoinPaymentState = { required: true, code: 'PURCHASE_REQUIRED',
        message: 'Продолжите начатую операцию.', availableSubscriptions: [], purchaseOptions: [] };
      // Current catalog/level changes cannot strand an already dispatched purchase.
      const purchaseOption = existingPending.state === 'PROVIDER_CREATE_PENDING'
        ? (existingPending.purchaseOptionSnapshot ?? this.resolveSelectedPurchaseOption(
            [...this.resolveBookingConfig(tournament).purchaseOptions, ...await this.fetchVivaJoinPurchaseOptions(tournament)],
            existingPending.selectedPurchaseOptionId)) : null;
    if (existingPending) {
      if (
        purchaseOption && existingPending.state === 'PROVIDER_CREATE_PENDING'
        && this.isPreparedPendingJoinTransactionBoundToTournament(
          existingPending,
          tournament,
          normalizedPhone,
          purchaseOption.id
        )
      ) {
        return this.continuePublicJoinTransactionCreation({
          tournament,
          pending: existingPending,
          purchaseOption,
          payment,
          input
        });
      }
      if (existingPending.state === 'PROVIDER_RESULT_UNKNOWN') {
        return this.buildProviderTransactionRecoveryRequired(tournament, payment);
      }
      if (
        existingPending.state === 'PAID_PENDING_FINALIZATION'
        && this.hasDurableVerifiedPayment(existingPending, tournament, normalizedPhone)
      ) {
        return this.finalizePaidPublicJoin(tournament, existingPending, {
          fallbackName: input.name,
          fallbackLevelLabel: normalizedLevel
        });
      }
      if (
        existingPending.operationType === 'SUBSCRIPTION_BOOKING'
        && (
          existingPending.state === 'PENDING_PAYMENT'
          || existingPending.state === 'BOOKING_CREATION_IN_PROGRESS'
        )
        && this.isPendingJoinPaymentBoundToTournament(existingPending, tournament, normalizedPhone)
      ) {
        return this.continuePublicJoinSubscriptionBooking(
          tournament,
          existingPending,
          input
        );
      }
      if (this.isPendingJoinPaymentReusable(existingPending, tournament, normalizedPhone)) {
        return {
          ok: true,
          code: 'PURCHASE_STARTED',
          message: 'Оплата уже создана. Завершите её, чтобы подтвердить участие.',
          tournamentId: tournament.id,
          tournamentSlug: tournament.slug,
          payment: {
            ...payment,
            checkoutUrl: existingPending.checkoutUrl,
            transactionId:
              existingPending.providerTransactionId ?? existingPending.transactionId
          }
        };
      }
      if (
        existingPending.state === 'PENDING_PAYMENT'
        && existingPending.operationType === 'TRANSACTION'
        && this.isPendingJoinPaymentBoundToTournament(existingPending, tournament, normalizedPhone)
        && !this.isFutureIsoDateTime(existingPending.paymentExpiresAt)
      ) {
        const verification = await this.verifyVivaTransaction({
          booking: this.resolveBookingConfig(tournament),
          transactionId:
            existingPending.providerTransactionId ?? existingPending.transactionId,
          authorizationHeader: input.vivaAuthorizationHeader
        });
        if (verification.status === 'PAID' && verification.evidence) {
          const marked = await this.markPendingJoinPaymentPaid(
            tournament,
            existingPending,
            verification.evidence
          );
          if (!marked) {
            return this.buildPaidJoinRecoveryRequired(tournament);
          }
          return this.finalizePaidPublicJoin(marked.tournament, marked.pending, {
            fallbackName: input.name,
            fallbackLevelLabel: normalizedLevel
          });
        }
      }
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Найдена незавершённая операция оплаты без безопасного продолжения. Требуется recovery, новая оплата не создана.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }
    }

    this.assertTournamentOwnerNewOperationsOpen();

    // A payment that already started passed the level gate at its start. Recovery/finalization
    // keeps that decision instead of refusing paid participation after a later range, tolerance
    // or rating change (ENFORCE only; LEGACY keeps the historical order).
    const startedPayment = this.tournamentLevelMode() === 'ENFORCE'
      && Boolean(this.findPendingJoinPayment(tournament, normalizedPhone));
    const access = startedPayment ? this.evaluateAccess(tournament, normalizedLevel)
      : await this.checkFreshTournamentLevel(tournament, input);
    if (!startedPayment) normalizedLevel = access.levelLabel;
    if (!access.ok && !startedPayment) {
      return {
        ok: false,
        code: access.code,
        message: access.message,
        tournamentSlug: tournament.slug,
        ...(access.levelDecision ? { levelDecision: access.levelDecision } : {})
      };
    }

    const payment = this.resolveJoinPayment(
      tournament,
      {
        id: normalizedPhone,
        authorized: true,
        authSource: 'headers',
        name: input.name,
        phone: normalizedPhone,
        levelLabel: normalizedLevel,
        onboardingCompleted: Boolean(normalizedLevel),
        subscriptions: this.readClientSubscriptionsFromInput(input)
      },
      normalizedLevel,
      await this.fetchVivaJoinPurchaseOptions(tournament)
    );

    if (
      !payment.required
      || (payment.code !== 'PURCHASE_REQUIRED' && payment.code !== 'SUBSCRIPTION_AVAILABLE')
    ) {
      return this.registerPublicParticipant(slug, input);
    }

    const booking = this.resolveBookingConfig(tournament);
    const requestedSubscriptionId = this.pickString(input.selectedSubscriptionId);
    const explicitlySelectedSubscription = payment.code === 'SUBSCRIPTION_AVAILABLE'
      && requestedSubscriptionId
      ? this.resolveSelectedClientSubscription(
          payment.availableSubscriptions,
          requestedSubscriptionId
        )
      : null;
    if (
      payment.code === 'SUBSCRIPTION_AVAILABLE'
      && requestedSubscriptionId
      && !explicitlySelectedSubscription
    ) {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Выбранный абонемент больше недоступен. Обновите список и выберите его заново.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }
    const selectedClientSubscription = payment.code === 'SUBSCRIPTION_AVAILABLE'
      ? (explicitlySelectedSubscription ?? payment.selectedSubscription)
      : null;
    const purchaseOption = selectedClientSubscription
      ? {
          id: selectedClientSubscription.id,
          label: selectedClientSubscription.label,
          priceLabel: '0',
          productType: 'SUBSCRIPTION' as const
        }
      : this.resolveSelectedPurchaseOption(
          payment.purchaseOptions,
          input.selectedPurchaseOptionId
        );
    if (!purchaseOption) {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Для покупки участия нужен тариф.',
        tournamentSlug: tournament.slug,
        payment
      };
    }

    if (!access.ok) {
      // Defensive: a new payment is never created without a passing level decision.
      return { ok: false, code: access.code, message: access.message, tournamentSlug: tournament.slug,
        ...(access.levelDecision ? { levelDecision: access.levelDecision } : {}) };
    }

    const finalAccess = await this.checkFreshTournamentLevel(tournament, input);
    if (!finalAccess.ok) return { ok: false, code: finalAccess.code, message: finalAccess.message,
      tournamentSlug: tournament.slug, levelDecision: finalAccess.levelDecision };
    normalizedLevel = finalAccess.levelLabel;
    const gender = await this.checkGenderAdmission(tournament, input);
    if (!gender.ok) return this.genderRefusal(tournament, gender);

    if (selectedClientSubscription) {
      return this.startPublicJoinSubscriptionBooking(
        tournament,
        booking,
        selectedClientSubscription,
        normalizedPhone,
        normalizedLevel,
        input,
        gender.decision
      );
    }

    const exerciseId = this.pickString(booking.vivaExerciseId);
    const studioId = this.pickString(booking.vivaStudioId);
    const widgetId = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    if (!exerciseId || !studioId || !widgetId) {
      throw new BadRequestException('Viva payment binding is incomplete');
    }
    const pending: PendingJoinPayment = {
      transactionId: `tournament-payment:${randomUUID()}`,
      state: 'PROVIDER_CREATE_PENDING',
      operationType: 'TRANSACTION',
      clientId: this.pickString(input.clientId) ?? undefined,
      phone: normalizedPhone,
      name: this.pickString(input.name) ?? undefined,
      levelLabel: normalizedLevel,
      notes: this.pickString(input.notes) ?? undefined,
      selectedPurchaseOptionId: purchaseOption.id,
      purchaseOptionSnapshot: structuredClone(purchaseOption),
      productType: this.resolveVivaTransactionProductType(purchaseOption.productType),
      exerciseId,
      studioId,
      widgetId,
      currency: 'RUB',
      eligibilitySnapshot: this.buildTournamentEligibilitySnapshot(
        tournament,
        normalizedPhone,
        normalizedLevel, gender.decision
      ),
      createdAt: new Date().toISOString()
    };
    const reserved = await this.savePendingJoinPayment(tournament, pending, gender.decision);
    if (!reserved) {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Место уже занято или другая операция записи выполняется. Новая оплата не создавалась.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        payment
      };
    }

    return this.continuePublicJoinTransactionCreation({
      tournament,
      pending,
      purchaseOption,
      payment,
      input
    });
  }

  async confirmPublicJoinAfterPayment(
    slug: string,
    input: {
      phone?: string;
      trustedIdentity?: object;
      fallbackName?: string;
      fallbackLevelLabel?: string;
      vivaAuthorizationHeader?: string;
    }
  ): Promise<TournamentRegistrationResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    this.assertTrustedRegistrationBinding(tournament, input.trustedIdentity);
    const normalizedPhone = this.normalizePhone(input.phone);
    if (!normalizedPhone) {
      return {
        ok: false,
        code: 'PHONE_REQUIRED',
        message: 'Для подтверждения оплаты нужен номер телефона.',
        tournamentSlug: tournament.slug
      };
    }

    const existingParticipant = this.findParticipantByPhone(
      tournament.participants,
      normalizedPhone
    );
    if (existingParticipant) {
      return {
        ok: true,
        code: 'ALREADY_REGISTERED',
        message: 'Игрок уже записан в турнир.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: existingParticipant
      };
    }

    const pending = this.findPendingJoinPayment(tournament, normalizedPhone);
    if (!pending) {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Не найдена ожидающая транзакция оплаты для этого номера.',
        tournamentSlug: tournament.slug
      };
    }

    if (!this.isPendingJoinPaymentBoundToTournament(pending, tournament, normalizedPhone)) {
      this.logger.warn(
        JSON.stringify({
          event: 'tournament_join_payment_binding_rejected',
          tournamentId: tournament.id,
          transactionId: pending.transactionId
        })
      );
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Транзакция не соответствует операции записи. Создайте новую оплату.',
        tournamentSlug: tournament.slug
      };
    }

    if (
      pending.state === 'PAID_PENDING_FINALIZATION'
      && this.hasDurableVerifiedPayment(pending, tournament, normalizedPhone)
    ) {
      return this.finalizePaidPublicJoin(tournament, pending, {
        fallbackName: input.fallbackName,
        fallbackLevelLabel: input.fallbackLevelLabel
      });
    }

    const verification = await this.verifyVivaTransaction({
      booking: this.resolveBookingConfig(tournament),
      transactionId: pending.providerTransactionId ?? pending.transactionId,
      authorizationHeader: input.vivaAuthorizationHeader
    });
    if (verification.status !== 'PAID' || !verification.evidence) {
      return {
        ok: false,
        code: 'PURCHASE_REQUIRED',
        message: 'Оплата пока не подтверждена Viva. Попробуйте обновить страницу через несколько секунд.',
        tournamentSlug: tournament.slug
      };
    }

    const marked = await this.markPendingJoinPaymentPaid(
      tournament,
      pending,
      verification.evidence
    );
    if (!marked) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }

    return this.finalizePaidPublicJoin(marked.tournament, marked.pending, {
      fallbackName: input.fallbackName,
      fallbackLevelLabel: input.fallbackLevelLabel
    });
  }

  async addPublicParticipantToWaitlist(
    slug: string,
    input: RegistrationInput
  ): Promise<TournamentRegistrationResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    const normalizedPhone = this.normalizePhone(input.phone);
    if (!normalizedPhone) {
      return {
        ok: false,
        code: 'PHONE_REQUIRED',
        message: 'Для добавления в лист ожидания нужен номер телефона.',
        tournamentSlug: tournament.slug
      };
    }

    const existingParticipant = tournament.participants.find(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (existingParticipant) {
      return {
        ok: true,
        code: 'ALREADY_REGISTERED',
        message: 'Игрок уже записан в турнир.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: existingParticipant
      };
    }

    const existingWaitlistParticipant = tournament.waitlist.find(
      (item) => this.normalizePhone(item.phone) === normalizedPhone
    );
    if (existingWaitlistParticipant) {
      return {
        ok: true,
        code: 'ALREADY_WAITLISTED',
        message: 'Игрок уже находится в листе ожидания.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        participant: existingWaitlistParticipant
      };
    }

    const access = await this.checkFreshTournamentLevel(tournament, input);
    if (!access.ok) return { ok: false, code: access.code, message: access.message,
      tournamentId: tournament.id, tournamentSlug: tournament.slug, levelDecision: access.levelDecision };
    const gender = await this.checkGenderAdmission(tournament, input);
    if (!gender.ok) return this.genderRefusal(tournament, gender);

    const participant = await this.enrichTournamentParticipantWithViva({
      name: String(input.name || '').trim() || normalizedPhone,
      phone: normalizedPhone,
      levelLabel: this.normalizeLevel(input.levelLabel) ?? undefined,
      gender: gender.decision.playerGender ?? 'MIXED',
      paymentStatus: 'UNPAID',
      status: 'WAITLIST' as const,
      waitlistReason: 'LEVEL_MISMATCH',
      registeredAt: new Date().toISOString(),
      notes: this.pickString(input.notes) ?? undefined
    });

    this.assertTournamentOwnerNewOperationsOpen();
    const nextWaitlist: TournamentParticipant[] = [...tournament.waitlist, participant];
    const appended = await this.tournamentsPersistence.appendPublicWaitlistWithAdmission(
      tournament.id, normalizedPhone, participant, gender.decision
    );
    if (!appended) return this.genderRefusal(tournament, { code: 'TOURNAMENT_RULE_CHANGED', message: 'Состав или правила турнира изменились. Обновите страницу.' });
    this.invalidatePublicDirectoryCache();
    await this.publishTournamentToSelectedCommunities(await this.hydrateCustomTournament(appended));

    return {
      ok: true,
      code: 'WAITLISTED',
      message:
        'Заявка добавлена в лист ожидания. Организатор сможет подтвердить участие после проверки уровня.',
      tournamentId: tournament.id,
      tournamentSlug: tournament.slug,
      participant
    };
  }

  async checkMechanicsAccess(
    slug: string,
    phone?: string
  ): Promise<TournamentMechanicsAccessResponse> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomBySlug(slug);
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return {
        ok: false,
        code: 'PHONE_REQUIRED',
        message: 'Для доступа к турнирной механике нужен номер телефона.',
        tournamentSlug: tournament.slug
      };
    }

    if (
      tournament.allowedManagerPhones.length === 0 ||
      tournament.allowedManagerPhones.includes(normalizedPhone)
    ) {
      return {
        ok: true,
        code: 'OK',
        message: 'Доступ к турнирной механике разрешён.',
        tournamentSlug: tournament.slug
      };
    }

    return {
      ok: false,
      code: 'ACCESS_DENIED',
      message: 'Этот номер телефона не допущен к управлению турниром.',
      tournamentSlug: tournament.slug
    };
  }

  private assertCheckoutTenant(tenantKey?: string): void {
    if (!tenantKey) {
      throw new BadRequestException('Tenant key is required');
    }
    if (tenantKey !== this.publicTenantKey) {
      throw new ForbiddenException('Tenant key is not allowed');
    }
  }

  private async verifyLkCheckoutAuth(input: {
    authorizationHeader?: string;
    expectedPhone: string;
    tenantKey?: string;
  }): Promise<LkCheckoutAuthProfile> {
    const token = this.extractBearerToken(input.authorizationHeader);
    if (!token) {
      throw new UnauthorizedException('Bearer token is required');
    }

    const verifiedClaims = await this.verifyLkJwtToken(token);
    const claims = verifiedClaims ?? this.decodeBearerClaimsToken(token);
    this.assertBearerNotExpired(claims);
    const userInfo = verifiedClaims
      ? await this.fetchLkUserInfoSafe(token)
      : await this.fetchLkUserInfo(token);
    // Decoded fallback claims may deny an expired token, but never grant identity.
    // Successful authenticated userinfo is the sole authority when signature verification failed.
    if (verifiedClaims && userInfo) {
      for (const extract of [this.extractLkAuthPhone, this.extractLkAuthClientId, this.extractLkAuthTenantKey,
        (profile: Record<string, unknown>) => this.pickString(profile.sub)]) {
        const signed = extract.call(this, verifiedClaims);
        const observed = extract.call(this, userInfo);
        if (signed && observed && signed !== observed) {
          throw new ForbiddenException('Verified checkout identity sources disagree');
        }
      }
    }
    const merged = verifiedClaims
      ? { ...verifiedClaims, ...(userInfo ?? {}) }
      : (userInfo ?? {});
    const phone = this.extractLkAuthPhone(merged);
    if (!phone) {
      throw new UnauthorizedException('LK auth token does not contain a phone');
    }
    if (phone !== input.expectedPhone) {
      throw new ForbiddenException('LK auth phone does not match checkout client');
    }

    const tokenTenant = this.extractLkAuthTenantKey(merged);
    if (tokenTenant && input.tenantKey && tokenTenant !== input.tenantKey) {
      throw new ForbiddenException('LK auth tenant does not match checkout tenant');
    }

    return {
      clientId: this.extractLkAuthClientId(verifiedClaims ?? userInfo ?? {}),
      userInfoClientId: this.extractLkAuthClientId(userInfo ?? {}),
      phone,
      name: this.extractLkAuthName(merged),
      tenantKey: tokenTenant
    };
  }

  private async assertTournamentHostingAccess(authorizationHeader?: string): Promise<void> {
    const token = await this.requireTournamentLkAccessToken(authorizationHeader);
    const cacheKey = createHash('sha256').update(token).digest('base64url');
    const hasAccess = await this.resolveTournamentHostingAccess(cacheKey, token);
    if (!hasAccess) {
      throw new ForbiddenException('Tournament hosting access is required');
    }
  }

  private async requireTournamentLkAccessToken(authorizationHeader?: string): Promise<string> {
    const token = this.extractBearerToken(authorizationHeader);
    if (!token) {
      throw new UnauthorizedException('Bearer token is required');
    }

    const claims = await this.verifyLkJwtToken(token);
    if (!claims) {
      throw new UnauthorizedException('LK auth token is invalid');
    }
    this.assertBearerNotExpired(claims);

    const tokenTenant = this.extractLkAuthTenantKey(claims);
    if (tokenTenant && tokenTenant !== this.publicTenantKey) {
      throw new ForbiddenException('LK auth tenant is not allowed');
    }

    return token;
  }

  private async resolveTournamentHostingAccess(
    cacheKey: string,
    token: string
  ): Promise<boolean> {
    const now = Date.now();
    const cached = this.tournamentHostingAccessCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.allowed;
    }
    if (cached) {
      this.tournamentHostingAccessCache.delete(cacheKey);
    }

    const active = this.tournamentHostingAccessInFlight.get(cacheKey);
    if (active) {
      return active;
    }

    const request = this.fetchTournamentHostingAccess(token)
      .then((allowed) => {
        this.pruneTournamentHostingAccessCache();
        this.tournamentHostingAccessCache.set(cacheKey, {
          allowed,
          expiresAt: Date.now() + this.tournamentHostingAccessCacheTtlMs
        });
        return allowed;
      })
      .finally(() => {
        this.tournamentHostingAccessInFlight.delete(cacheKey);
      });
    this.tournamentHostingAccessInFlight.set(cacheKey, request);
    return request;
  }

  private async fetchTournamentHostingAccess(token: string): Promise<boolean> {
    return this.hasTournamentHostingAccess(await this.fetchVivaOwnProfile(token, this.vivaEndUserWidgetId));
  }

  private async fetchVivaOwnProfile(token: string, tenantKey: string): Promise<unknown> {
    const profileUrl = new URL(
      `/end-user/api/v1/${encodeURIComponent(tenantKey)}/profile`,
      `${this.vivaEndUserApiBaseUrl}/`
    );
    let response: globalThis.Response;
    try {
      response = await fetch(profileUrl.toString(), {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': this.vivaEndUserUserAgent
        },
        redirect: 'error',
        signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
      });
    } catch (_error) {
      throw this.tournamentProfileUnavailable();
    }

    if (response.status === 401 || response.status === 403) {
      throw new UnauthorizedException('LK auth token is invalid');
    }
    if (response.status !== 200) {
      throw this.tournamentProfileUnavailable();
    }

    return response.json().catch(() => null);
  }

  private tournamentProfileUnavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({ code: 'TOURNAMENT_PROFILE_UNAVAILABLE',
      message: 'Профиль Viva временно недоступен. Повторите попытку позже.' });
  }

  private async confirmTournamentActor(actor: LkIdentityActor, auth?: string): Promise<ConfirmedTournamentActor> {
    if (!actor.phoneNorm) throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    if (actor.clientId) return { ...actor, clientId: actor.clientId };

    const token = this.extractBearerToken(auth);
    if (!token || !actor.verified || !/^[A-Za-z0-9_-]+$/.test(actor.tenantKey)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    const profile = this.toRecord(await this.fetchVivaOwnProfile(token, actor.tenantKey));
    if (!profile) throw this.tournamentProfileUnavailable();

    const client = this.toRecord(profile.client);
    const { id: clientId } = profile;
    const ids = [profile.uuid, client?.id, client?.uuid, ...this.lkClientIdValues(profile)];
    const phones = [profile, client].flatMap(row =>
      [row?.phone, row?.phoneNumber, row?.phone_number, row?.mobile, row?.mobilePhone, row?.mobile_phone]
    ).filter(value => value != null);
    const tenants = [profile.tenantKey, profile.tenant_key, profile.tenant, profile.widgetId, profile.widget_id];
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(clientId)
      || ids.some(value => value != null && value !== clientId)
      || !phones.length || phones.some(value => typeof value !== 'string' || !/^[+0-9 ().-]+$/.test(value)
        || this.normalizePhone(value) !== actor.phoneNorm)
      || tenants.some(value => value != null && value !== actor.tenantKey)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH',
        message: 'Не удалось подтвердить игрока.' });
    }
    return { ...actor, clientId };
  }

  private async resolveTournamentActor(auth?: string): Promise<ConfirmedTournamentActor> {
    if (!this.lkIdentityService) throw new ServiceUnavailableException({ code: 'TOURNAMENT_ELIGIBILITY_NOT_CONFIGURED' });
    const { actor } = await this.lkIdentityService.verifyTrustedBearer(auth);
    return this.confirmTournamentActor(actor, auth);
  }

  private assertTrustedRegistrationBinding(tournament: CustomTournament, trustedIdentity?: object): void {
    const identity = trustedIdentity && this.trustedRegistrationIdentities.get(trustedIdentity);
    if (identity) this.assertTournamentActorBinding(tournament, identity);
  }

  private assertTournamentActorBinding(tournament: CustomTournament, actor: TournamentActorIdentity): void {
    const widgetId = this.resolveBookingConfig(tournament, true).vivaWidgetId;
    if (actor.tenantKey && widgetId && widgetId !== actor.tenantKey) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    if (!actor.clientId) return;

    const rows = this.toRecord(this.toRecord(tournament.details)?.booking)?.pendingJoinPayments;
    for (const item of Array.isArray(rows) ? rows : []) {
      const row = this.toRecord(item);
      const clientId = this.pickString(row?.clientId);
      const phone = this.normalizePhone(row?.phone);
      if (!clientId || !phone || ['FAILED', 'EXPIRED', 'OWNER_CANCELLED'].includes(String(row?.state))
        || (row?.state === 'OWNER_COMPLETED' && row.ownerCommand == null)) continue;
      if ((clientId === actor.clientId) !== (phone === actor.phone)) {
        throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
      }
    }
  }

  private pruneTournamentHostingAccessCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.tournamentHostingAccessCache) {
      if (entry.expiresAt <= now) {
        this.tournamentHostingAccessCache.delete(key);
      }
    }
    while (this.tournamentHostingAccessCache.size >= 512) {
      const oldestKey = this.tournamentHostingAccessCache.keys().next().value as string | undefined;
      if (!oldestKey) {
        break;
      }
      this.tournamentHostingAccessCache.delete(oldestKey);
    }
  }

  private hasTournamentHostingAccess(payload: unknown): boolean {
    const root = this.toRecord(payload);
    const profiles = [
      root,
      this.toRecord(root?.data),
      this.toRecord(root?.profile),
      this.toRecord(root?.client)
    ].filter((item): item is Record<string, unknown> => Boolean(item));

    return profiles.some((profile) => {
      const fields = [profile.customFields, profile.custom_fields, profile.fields]
        .find((value) => Array.isArray(value));
      if (!Array.isArray(fields)) {
        return false;
      }

      return fields.some((candidate) => {
        const field = this.toRecord(candidate);
        if (!field) {
          return false;
        }
        const customField = this.toRecord(field.customField);
        const fieldId = this.pickString(field.id)
          ?? this.pickString(field.customFieldId)
          ?? this.pickString(field.custom_field_id)
          ?? this.pickString(customField?.id);
        if (fieldId !== TOURNAMENT_HOSTING_ACCESS_FIELD_ID) {
          return false;
        }

        const selectedValues = this.pickStringArray(field.value)
          ?? this.pickStringArray(field.values)
          ?? this.pickStringArray(customField?.value)
          ?? [
            this.pickString(field.value),
            this.pickString(field.values),
            this.pickString(customField?.value)
          ].filter((value): value is string => Boolean(value));
        if (selectedValues.some((value) => (
          value.trim().toLowerCase() === TOURNAMENT_HOSTING_ACCESS_VALUE
        ))) {
          return true;
        }

        const attributes = this.toRecord(field.attributes)
          ?? this.toRecord(customField?.attributes);
        const options = Array.isArray(attributes?.options)
          ? attributes.options
          : [];
        return options.some((candidateOption) => {
          const option = this.toRecord(candidateOption);
          const optionId = this.pickString(option?.id);
          const optionName = this.pickString(option?.name)?.toLowerCase();
          return Boolean(
            optionId
            && selectedValues.includes(optionId)
            && optionName === TOURNAMENT_HOSTING_ACCESS_VALUE
          );
        });
      });
    });
  }

  private readCustomEnergyPricing(body: Record<string, unknown>): {
    amountMinor: number;
    baseAmountMinor: number;
    discountAmountMinor: number;
    discountReason?: string;
  } {
    const pricing = this.toRecord(body.pricing) ?? {};
    const amountMinor = this.readMinorUnitInteger(pricing.amountMinor);
    const baseAmountMinor = this.readMinorUnitInteger(pricing.baseAmountMinor);
    const discountAmountMinor = this.readMinorUnitInteger(pricing.discountAmountMinor);
    if (amountMinor === undefined) {
      throw new BadRequestException('pricing.amountMinor is required');
    }
    if (baseAmountMinor === undefined || baseAmountMinor <= 0) {
      throw new BadRequestException('pricing.baseAmountMinor is required');
    }
    if (discountAmountMinor === undefined) {
      throw new BadRequestException('pricing.discountAmountMinor is required');
    }
    if (baseAmountMinor - discountAmountMinor !== amountMinor) {
      throw new BadRequestException('pricing.amountMinor must equal baseAmountMinor minus discountAmountMinor');
    }

    return {
      amountMinor,
      baseAmountMinor,
      discountAmountMinor,
      discountReason: this.pickString(pricing.discountReason) ?? undefined
    };
  }

  private assertCustomEnergyProduct(product: Record<string, unknown>): void {
    const type = this.pickString(product.type)?.toUpperCase();
    const kind = this.pickString(product.kind)?.toUpperCase();
    const name = this.pickString(product.name) ?? '';
    if (type && type !== 'SUBSCRIPTION') {
      throw new BadRequestException('Custom energy product must be a subscription');
    }
    if (kind && kind !== 'TOURNAMENT_CUSTOM_ENERGY') {
      throw new BadRequestException('Unsupported custom energy product kind');
    }
    if (name && !(/энерг/i.test(name) && /турнир/i.test(name))) {
      throw new BadRequestException('Unsupported custom energy product name');
    }
  }

  private assertCheckoutExercisePayload(
    routeExerciseId: string,
    tournamentPayload: Record<string, unknown>
  ): void {
    const payloadTournamentExerciseId = this.pickString(tournamentPayload.exerciseId);
    if (payloadTournamentExerciseId && payloadTournamentExerciseId !== routeExerciseId) {
      throw new BadRequestException('tournament.exerciseId does not match route exerciseId');
    }
  }

  private async resolveCustomTournamentForEnergyCheckout(
    exerciseId: string,
    tournamentPayload: Record<string, unknown>
  ): Promise<CustomTournament> {
    this.ensurePersistenceEnabled();
    const refs = [
      this.pickString(tournamentPayload.linkedCustomTournamentId),
      this.pickString(tournamentPayload.id),
      this.pickString(tournamentPayload.sourceTournamentId),
      exerciseId
    ].filter((item): item is string => Boolean(item));

    for (const ref of refs) {
      try {
        const tournament = await this.requireCustomByPublicRef(ref);
        const booking = this.resolveBookingConfig(tournament);
        const bookingExerciseId =
          this.pickString(booking.vivaExerciseId)
          ?? this.pickString(tournament.exerciseId)
          ?? this.pickString(tournament.sourceTournamentId);
        if (!bookingExerciseId || bookingExerciseId === exerciseId) {
          return tournament;
        }
      } catch (error) {
        if (!(error instanceof NotFoundException)) {
          throw error;
        }
      }
    }

    const tournaments = await this.listHydratedCustomTournamentsSafe();
    const matched = tournaments.find((tournament) => {
      const booking = this.resolveBookingConfig(tournament);
      return (
        this.pickString(booking.vivaExerciseId) === exerciseId ||
        this.pickString(tournament.exerciseId) === exerciseId ||
        this.pickString(tournament.sourceTournamentId) === exerciseId
      );
    });
    if (!matched) {
      throw new NotFoundException(`Custom tournament for exercise ${exerciseId} not found`);
    }
    return matched;
  }

  private assertCustomEnergyPricingMatchesTournament(
    tournament: CustomTournament,
    pricing: {
      amountMinor: number;
      baseAmountMinor: number;
      discountAmountMinor: number;
    }
  ): void {
    const skinAmount = this.parseMoneyAmount(tournament.skin?.priceLabel);
    if (!skinAmount) {
      throw new BadRequestException('Tournament does not have a custom energy price');
    }

    const expectedAmountMinor = skinAmount * 100;
    const expectedBaseAmountMinor =
      this.readPositiveNumberEnv(
        'TOURNAMENT_ENERGY_BASE_AMOUNT',
        TOURNAMENT_ENERGY_BASE_AMOUNT
      ) * 100;
    const expectedDiscountAmountMinor = Math.max(
      0,
      expectedBaseAmountMinor - expectedAmountMinor
    );
    if (pricing.amountMinor !== expectedAmountMinor) {
      throw new BadRequestException('pricing.amountMinor does not match tournament custom price');
    }
    if (pricing.baseAmountMinor !== expectedBaseAmountMinor) {
      throw new BadRequestException('pricing.baseAmountMinor does not match tournament base price');
    }
    if (pricing.discountAmountMinor !== expectedDiscountAmountMinor) {
      throw new BadRequestException('pricing.discountAmountMinor does not match tournament discount');
    }
  }

  private buildTournamentEnergyDiscountReason(
    tournament: CustomTournament,
    tournamentPayload?: Record<string, unknown>
  ): string {
    const title = this.pickString(tournamentPayload?.title)
      ?? this.pickString(tournamentPayload?.name)
      ?? this.pickString(tournamentPayload?.tournamentTitle)
      ?? this.pickString(tournamentPayload?.label)
      ?? this.pickString(tournament.skin?.title)
      ?? this.pickString(tournament.name)
      ?? tournament.id;
    const dateLabel = this.resolveTournamentEnergyDateLabel(tournament, tournamentPayload);
    return `Участие в турнире «${title}» ${dateLabel}`;
  }

  private matchesTournamentEnergyDiscountReason(
    value: string,
    tournament: CustomTournament,
    tournamentPayload?: Record<string, unknown>
  ): boolean {
    const normalized = this.normalizeWhitespace(value);
    const expectedDateLabel = this.resolveTournamentEnergyDateLabel(tournament, tournamentPayload);
    const pattern = /^Участие в турнире «(.+)» (\d{2}\.\d{2}\.\d{4})$/;
    const match = normalized.match(pattern);
    if (!match) {
      return false;
    }
    if (match[2] !== expectedDateLabel) {
      return false;
    }

    const allowedTitles = new Set(
      [
        this.pickString(tournamentPayload?.title),
        this.pickString(tournamentPayload?.name),
        this.pickString(tournamentPayload?.tournamentTitle),
        this.pickString(tournament.skin?.title),
        this.pickString(tournament.name)
      ]
        .filter((item): item is string => Boolean(item))
        .map((item) => this.normalizeWhitespace(item))
    );
    return allowedTitles.size === 0 || allowedTitles.has(this.normalizeWhitespace(match[1]));
  }

  private resolveTournamentEnergyDateLabel(
    tournament: CustomTournament,
    tournamentPayload?: Record<string, unknown>
  ): string {
    const payloadDateLabel = this.pickString(tournamentPayload?.dateLabel);
    if (payloadDateLabel && /^\d{2}\.\d{2}\.\d{4}$/.test(payloadDateLabel)) {
      return payloadDateLabel;
    }

    const payloadDate = this.pickString(tournamentPayload?.date);
    if (payloadDate && /^\d{4}-\d{2}-\d{2}$/.test(payloadDate)) {
      const parsed = new Date(`${payloadDate}T00:00:00+03:00`);
      if (Number.isFinite(parsed.getTime())) {
        return new Intl.DateTimeFormat('ru-RU', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          timeZone: 'Europe/Moscow'
        }).format(parsed);
      }
    }

    const payloadStartsAt = this.pickString(tournamentPayload?.startsAt);
    if (payloadStartsAt && Number.isFinite(Date.parse(payloadStartsAt))) {
      return new Intl.DateTimeFormat('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'Europe/Moscow'
      }).format(new Date(payloadStartsAt));
    }

    return this.formatTournamentDateLabel(tournament);
  }

  private toCustomEnergyCheckoutResponse(input: {
    exerciseId: string;
    amountMinor: number;
    vivaCheckout: VivaAdminTournamentEnergyCheckoutResult;
  }): TournamentCustomEnergyCheckoutResponse {
    const toPayMinor = input.vivaCheckout.toPayMinor ?? input.amountMinor;
    if (
      toPayMinor > 0 &&
      !input.vivaCheckout.paymentUrl &&
      input.vivaCheckout.paid !== true
    ) {
      throw new BadRequestException('Viva created a payable transaction without payment URL');
    }
    if (toPayMinor > 0 && toPayMinor !== input.amountMinor) {
      throw new BadRequestException('Viva transaction amount does not match checkout amount');
    }

    return {
      ok: true,
      exerciseId: input.exerciseId,
      clientId: input.vivaCheckout.clientId,
      subscriptionId: input.vivaCheckout.subscriptionId,
      transactionId: input.vivaCheckout.transactionId,
      paymentUrl: input.vivaCheckout.paymentUrl,
      toPayMinor: input.vivaCheckout.paid === true ? 0 : toPayMinor,
      paymentExpiresAt: input.vivaCheckout.paymentExpiresAt,
      paid: input.vivaCheckout.paid === true ? true : undefined
    };
  }

  private extractBearerToken(authorizationHeader?: string): string | null {
    const value = this.pickString(authorizationHeader);
    const match = value?.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || null;
  }

  private async verifyLkJwtToken(token: string): Promise<Record<string, unknown> | null> {
    const parts = this.decodeBearerJwtParts(token);
    if (!parts) {
      return null;
    }

    const algorithm = this.pickString(parts.header.alg);
    if (algorithm !== 'RS256') {
      return null;
    }

    const key = await this.resolveLkJwksKey(parts.header);
    if (!key) {
      return null;
    }

    const keyObject = createPublicKey({
      key: key as unknown as JsonWebKey,
      format: 'jwk'
    });
    const isValid = verifySignature(
      'RSA-SHA256',
      Buffer.from(parts.signingInput),
      keyObject,
      parts.signature
    );
    if (!isValid) {
      return null;
    }

    this.assertBearerIssuer(parts.claims);
    return parts.claims;
  }

  private async fetchLkUserInfo(token: string): Promise<Record<string, unknown>> {
    const url = new URL(
      `/realms/${encodeURIComponent(this.lkKeycloakRealm)}/protocol/openid-connect/userinfo`,
      `${this.lkKeycloakBaseUrl}/`
    );
    const response = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: this.buildAbortSignal(this.lkAuthRequestTimeoutMs)
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new UnauthorizedException('LK auth token is invalid');
    }
    const record = this.toRecord(payload);
    if (!record) {
      throw new UnauthorizedException('LK auth token profile is invalid');
    }
    return record;
  }

  private async fetchLkUserInfoSafe(token: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.fetchLkUserInfo(token);
    } catch (_error) {
      return null;
    }
  }

  private decodeBearerClaimsToken(token: string): Record<string, unknown> | null {
    return this.decodeBearerJwtParts(token)?.claims ?? null;
  }

  private decodeBearerJwtParts(token: string): LkJwtParts | null {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }
    try {
      const header = this.toRecord(
        JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
      );
      const claims = this.toRecord(
        JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
      );
      if (!header || !claims) {
        return null;
      }
      return {
        header,
        claims,
        signingInput: `${parts[0]}.${parts[1]}`,
        signature: Buffer.from(parts[2], 'base64url')
      };
    } catch (_error) {
      return null;
    }
  }

  private async resolveLkJwksKey(header: Record<string, unknown>): Promise<LkJwksKey | null> {
    const keys = await this.fetchLkJwksKeys();
    if (keys.length === 0) {
      return null;
    }

    const kid = this.pickString(header.kid);
    const alg = this.pickString(header.alg);
    if (kid) {
      return keys.find((key) => key.kid === kid && (!alg || !key.alg || key.alg === alg)) ?? null;
    }
    return keys.find((key) => !alg || !key.alg || key.alg === alg) ?? null;
  }

  private async fetchLkJwksKeys(): Promise<LkJwksKey[]> {
    if (this.lkJwksCache && this.lkJwksCache.expiresAt > Date.now()) {
      return this.lkJwksCache.keys;
    }

    const url = new URL(
      `/realms/${encodeURIComponent(this.lkKeycloakRealm)}/protocol/openid-connect/certs`,
      `${this.lkKeycloakBaseUrl}/`
    );
    try {
      const response = await fetch(url.toString(), {
        headers: { Accept: 'application/json' },
        signal: this.buildAbortSignal(this.lkAuthRequestTimeoutMs)
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        return [];
      }
      const record = this.toRecord(payload);
      const keys = Array.isArray(record?.keys)
        ? record.keys.filter((item): item is LkJwksKey => this.isJwksKey(item))
        : [];
      this.lkJwksCache = {
        keys,
        expiresAt: Date.now() + this.lkJwksCacheTtlMs
      };
      return keys;
    } catch (_error) {
      return [];
    }
  }

  private isJwksKey(value: unknown): value is LkJwksKey {
    const record = this.toRecord(value);
    return Boolean(
      record &&
      this.pickString(record.kty) &&
      this.pickString(record.n) &&
      this.pickString(record.e)
    );
  }

  private assertBearerNotExpired(claims: Record<string, unknown> | null): void {
    const exp = this.pickNumber(claims?.exp);
    if (exp !== undefined && exp <= Math.floor(Date.now() / 1000)) {
      throw new UnauthorizedException('LK auth token is expired');
    }
  }

  private assertBearerIssuer(claims: Record<string, unknown>): void {
    const issuer = this.pickString(claims.iss);
    if (!issuer) {
      return;
    }

    const expectedIssuer = new URL(
      `/realms/${encodeURIComponent(this.lkKeycloakRealm)}`,
      `${this.lkKeycloakBaseUrl}/`
    ).toString();
    if (issuer.replace(/\/+$/, '') !== expectedIssuer.replace(/\/+$/, '')) {
      throw new UnauthorizedException('LK auth token issuer is invalid');
    }
  }

  private extractLkAuthPhone(profile: Record<string, unknown>): string | undefined {
    const client = this.toRecord(profile.client);
    const values: unknown[] = [profile.phone_number, profile.phone, profile.mobile, client?.phone_number,
      client?.phone, client?.mobile].filter(value => value != null);
    if (/^7\d{10}$/.test(this.normalizePhone(profile.preferred_username) ?? '')) values.push(profile.preferred_username);
    const phones = values.map(value => this.normalizePhone(value));
    if (phones.includes(null) || new Set(phones).size > 1) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    return phones[0] ?? undefined;
  }

  private lkClientIdValues(profile: Record<string, unknown>): unknown[] {
    const client = this.toRecord(profile.client);
    return [profile, client].flatMap(row =>
      [row?.clientId, row?.client_id, row?.vivaClientId, row?.viva_client_id]);
  }

  private extractLkAuthClientId(profile: Record<string, unknown>): string | undefined {
    const ids = [...this.lkClientIdValues(profile), this.toRecord(profile.client)?.id]
      .filter(value => value != null).map(value => this.pickString(value));
    if (ids.includes(undefined) || new Set(ids).size > 1) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    return ids[0];
  }

  private extractLkAuthTenantKey(profile: Record<string, unknown>): string | undefined {
    const tenants = [profile.tenantKey, profile.tenant_key, profile.tenant]
      .filter(value => value != null).map(value => this.pickString(value));
    if (tenants.includes(undefined) || new Set(tenants).size > 1) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    return tenants[0];
  }

  private extractLkAuthName(profile: Record<string, unknown>): string | undefined {
    const client = this.toRecord(profile.client) ?? {};
    const compositeName = [this.pickString(profile.given_name), this.pickString(profile.family_name)]
      .filter(Boolean)
      .join(' ');
    return (
      this.pickString(profile.name)
      ?? this.pickString(profile.displayName)
      ?? this.pickString(profile.display_name)
      ?? this.pickString(compositeName)
      ?? this.pickString(client.name)
      ?? undefined
    );
  }

  private readMinorUnitInteger(value: unknown): number | undefined {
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

  private formatTournamentDateLabel(tournament: CustomTournament): string {
    const source = this.pickString(tournament.startsAt) ?? this.pickString(tournament.createdAt);
    const date = source && Number.isFinite(Date.parse(source)) ? new Date(source) : new Date();
    return new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'Europe/Moscow'
    }).format(date);
  }

  private pickHttpUrl(value: unknown): string | undefined {
    const url = this.pickString(value);
    return url && /^https?:\/\//i.test(url) ? url : undefined;
  }

  private normalizeWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
  }

  private async listSourceTournaments(options?: {
    date?: string;
    from?: string;
    to?: string;
    readModelOnly?: boolean;
  }): Promise<Tournament[]> {
    const {
      readModelOnly = false,
      ...snapshotOptions
    } = options ?? {};
    const snapshotTournaments = await this.vivaTournamentSnapshotService?.listTournaments({
      ...snapshotOptions,
      refreshOnRead: !readModelOnly
    });
    if (snapshotTournaments) {
      return snapshotTournaments.map(tournament => this.withoutSnapshotLevels(tournament));
    }
    if (readModelOnly) {
      return [];
    }

    const vivaTournaments = await this.vivaTournamentsService.listTournaments(options);
    if (vivaTournaments) {
      return vivaTournaments.map(tournament => this.withoutSnapshotLevels(tournament));
    }

    return this.lkPadelHubClient.listTournaments();
  }

  private buildPublicDirectorySnapshotMetadata(): Partial<TournamentPublicDirectoryResponse> {
    const freshness = this.vivaTournamentSnapshotService?.getFreshnessMetadata();
    if (!freshness) {
      return {};
    }
    return {
      stale: freshness.stale,
      refreshInProgress: freshness.refreshInProgress,
      snapshotAvailable: freshness.snapshotAvailable,
      snapshotRefreshEnabled: freshness.refreshEnabled,
      snapshotReadModelEnabled: freshness.readModelEnabled,
      ...(freshness.snapshotAgeMs !== undefined ? { snapshotAgeMs: freshness.snapshotAgeMs } : {}),
      ...(freshness.lastSuccessfulAt ? { lastSuccessfulAt: freshness.lastSuccessfulAt } : {})
    };
  }

  private async listCustomTournamentsSafe(): Promise<CustomTournament[]> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return [];
    }

    try {
      return await this.tournamentsPersistence.listCustomTournaments();
    } catch (error) {
      this.logger.warn(
        `Failed to load custom tournaments, fallback to source only: ${String(error)}`
      );
      return [];
    }
  }

  private async listHydratedCustomTournamentsSafe(): Promise<CustomTournament[]> {
    const tournaments = await this.listCustomTournamentsSafe();
    const sourceTournamentsById = await this.buildSourceTournamentMapForCustomTournaments(tournaments);
    return Promise.all(
      tournaments.map(async (tournament) => {
        try {
          return await this.hydrateCustomTournamentFromSourceMap(tournament, sourceTournamentsById);
        } catch (error) {
          this.logger.warn(
            `Failed to hydrate public tournament ${tournament.id}: ${String(error)}`
          );
          return tournament;
        }
      })
    );
  }

  private async buildSourceTournamentMapForCustomTournaments(
    tournaments: CustomTournament[],
    options?: {
      includeDetailedSource?: boolean;
      readModelOnly?: boolean;
    }
  ): Promise<Map<string, Tournament>> {
    const sourceIds = new Set(
      tournaments
        .map((tournament) => this.pickString(tournament.sourceTournamentId))
        .filter((sourceId): sourceId is string => Boolean(sourceId))
    );
    if (sourceIds.size === 0) {
      return new Map();
    }

    try {
      const sourceTournaments = await this.listSourceTournaments({
        readModelOnly: options?.readModelOnly === true
      });
      const sourceTournamentsById = new Map(
        sourceTournaments
          .filter((tournament) => sourceIds.has(tournament.id))
          .map((tournament) => [tournament.id, tournament])
      );
      if (options?.includeDetailedSource === false) {
        return sourceTournamentsById;
      }
      await Promise.all(
        Array.from(sourceIds).map(async (sourceId) => {
          const detailedTournament = await this.findSourceTournamentById(sourceId);
          if (detailedTournament) {
            sourceTournamentsById.set(sourceId, detailedTournament);
          }
        })
      );
      return sourceTournamentsById;
    } catch (error) {
      this.logger.warn(`Failed to load source tournaments for public list: ${String(error)}`);
      return new Map();
    }
  }

  private async findCustomTournamentByIdSafe(id: string): Promise<CustomTournament | null> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return null;
    }

    try {
      const tournament = await this.tournamentsPersistence.findCustomTournamentById(id);
      return tournament ? await this.hydrateCustomTournament(tournament) : null;
    } catch (error) {
      this.logger.warn(
        `Failed to lookup custom tournament by id ${id}, fallback to source only: ${String(error)}`
      );
      return null;
    }
  }

  private async findCustomTournamentByIdReadModelSafe(
    id: string,
    options?: TournamentReadModelLookupOptions
  ): Promise<CustomTournament | null> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return null;
    }

    try {
      const tournament = await this.tournamentsPersistence.findCustomTournamentById(id);
      if (!tournament) {
        return null;
      }
      return options?.refreshSourceSnapshot === false
        ? (options.mergeEmbeddedSourceSnapshot === false
          ? this.ensureTournamentDefaults(tournament)
          : this.mergeCustomWithSourceTournament(tournament))
        : await this.mergeCustomWithPersistedSourceReadModel(tournament, options);
    } catch (error) {
      this.logger.warn(
        `Failed to read custom tournament ${id} from persisted read model: ${String(error)}`
      );
      throw new ServiceUnavailableException(
        'Tournament read model is temporarily unavailable'
      );
    }
  }

  private async findSourceTournamentByIdSafe(id: string): Promise<Tournament | null> {
    try {
      return await this.findSourceTournamentById(id);
    } catch (error) {
      this.logger.warn(`Failed to lookup source tournament by id ${id}: ${String(error)}`);
      return null;
    }
  }

  private scheduleMissingSourceSkinStatusSync(
    customTournaments: CustomTournament[],
    sourceIds: Set<string>,
    options?: TournamentListOptions
  ): void {
    if (!this.tournamentsPersistence.isEnabled()) {
      return;
    }

    const missingLinkedTournaments = customTournaments.filter((tournament) => {
      const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
      return (
        sourceTournamentId !== undefined
        && !sourceIds.has(sourceTournamentId)
        && !this.isCanceledTournamentStatus(tournament.status)
        && this.matchesTournamentListFilters(this.toTournamentListItem(tournament), options)
      );
    });
    if (missingLinkedTournaments.length === 0) {
      return;
    }

    const syncKey = [
      this.normalizePublicDate(options?.date) ?? 'all',
      this.normalizeTournamentListDateTime(options?.from) ?? 'none',
      this.normalizeTournamentListDateTime(options?.to) ?? 'none',
      missingLinkedTournaments.map((tournament) => tournament.id).sort().join(',')
    ].join(':');
    if (this.missingSourceSkinStatusSyncInFlight.has(syncKey)) {
      return;
    }
    this.missingSourceSkinStatusSyncInFlight.add(syncKey);

    setTimeout(() => {
      void this.syncMissingSourceSkinStatuses(missingLinkedTournaments, syncKey);
    }, 0);
  }

  private async syncMissingSourceSkinStatuses(
    tournaments: CustomTournament[],
    syncKey: string
  ): Promise<void> {
    const syncRun = this.missingSourceSkinStatusSyncQueue.then(() =>
      this.runMissingSourceSkinStatusSync(tournaments)
    );
    this.missingSourceSkinStatusSyncQueue = syncRun.catch(() => undefined);

    try {
      await syncRun;
    } catch (error) {
      this.logger.warn(`Failed to sync missing Viva tournament skins: ${String(error)}`);
    } finally {
      this.missingSourceSkinStatusSyncInFlight.delete(syncKey);
    }
  }

  private async runMissingSourceSkinStatusSync(tournaments: CustomTournament[]): Promise<void> {
    for (const tournament of tournaments) {
      try {
        const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
        if (!sourceTournamentId) {
          continue;
        }

        const sourceTournament = await this.findSourceTournamentByIdSafe(sourceTournamentId);
        const adminCanceledState = await this.resolveSourceCanceledStateFromVivaAdmin(sourceTournamentId);
        const shouldCancel =
          (sourceTournament && this.isCanceledTournamentStatus(sourceTournament.status))
          || adminCanceledState === 'CANCELED';
        if (!shouldCancel) {
          continue;
        }

        await this.tournamentsPersistence.updateCustomTournament(tournament.id, {
          status: TournamentStatus.CANCELED,
          statusReason:
            'Автоотмена Viva sync: связанный турнир в источнике Viva имеет статус CANCELED.',
          statusSource: 'VIVA_SYNC',
          autoStatusChange: true,
          actor: {
            id: 'system:viva-sync',
            name: 'Viva sync'
          }
        });
        this.invalidatePublicDirectoryCache();
      } catch (error) {
        this.logger.warn(
          `Failed to sync missing Viva tournament skin ${tournament.id}: ${String(error)}`
        );
      }
    }
  }

  private async findCustomTournamentBySourceIdSafe(
    sourceTournamentId: string
  ): Promise<CustomTournament | null> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return null;
    }

    try {
      const tournament = await this.tournamentsPersistence.findCustomTournamentBySourceTournamentId(
        sourceTournamentId
      );
      return tournament ? await this.hydrateCustomTournament(tournament) : null;
    } catch (error) {
      this.logger.warn(
        `Failed to lookup custom tournament by source id ${sourceTournamentId}: ${String(error)}`
      );
      return null;
    }
  }

  private async findCustomTournamentBySourceIdReadModelSafe(
    sourceTournamentId: string,
    options?: TournamentReadModelLookupOptions
  ): Promise<CustomTournament | null> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return null;
    }

    try {
      const tournament = await this.tournamentsPersistence.findCustomTournamentBySourceTournamentId(
        sourceTournamentId
      );
      if (!tournament) {
        return null;
      }
      return options?.refreshSourceSnapshot === false
        ? (options.mergeEmbeddedSourceSnapshot === false
          ? this.ensureTournamentDefaults(tournament)
          : this.mergeCustomWithSourceTournament(tournament))
        : await this.mergeCustomWithPersistedSourceReadModel(tournament, options);
    } catch (error) {
      this.logger.warn(
        `Failed to read custom tournament by source ${sourceTournamentId} from persisted read model: ${String(error)}`
      );
      throw new ServiceUnavailableException(
        'Tournament read model is temporarily unavailable'
      );
    }
  }

  private async findCustomTournamentByExerciseIdReadModelSafe(
    exerciseId: string,
    options?: TournamentReadModelLookupOptions
  ): Promise<CustomTournament | null> {
    if (!this.tournamentsPersistence.isEnabled()) {
      return null;
    }

    try {
      const tournament = await this.tournamentsPersistence.findCustomTournamentByExerciseId(
        exerciseId
      );
      if (!tournament) {
        return null;
      }
      return options?.refreshSourceSnapshot === false
        ? (options.mergeEmbeddedSourceSnapshot === false
          ? this.ensureTournamentDefaults(tournament)
          : this.mergeCustomWithSourceTournament(tournament))
        : await this.mergeCustomWithPersistedSourceReadModel(tournament, options);
    } catch (error) {
      this.logger.warn(
        `Failed to read custom tournament by exercise ${exerciseId} from persisted read model: ${String(error)}`
      );
      throw new ServiceUnavailableException(
        'Tournament read model is temporarily unavailable'
      );
    }
  }

  private async findSourceTournamentById(id: string): Promise<Tournament | null> {
    if (typeof this.vivaTournamentsService.findTournamentById === 'function') {
      const vivaTournament = await this.vivaTournamentsService.findTournamentById(id);
      if (vivaTournament) {
        return this.withoutSnapshotLevels(vivaTournament);
      }
    }

    const sourceTournaments = await this.listSourceTournaments();
    return sourceTournaments.find((item) => item.id === id || item.exerciseId === id) ?? null;
  }

  private async resolveSourceCanceledStateFromVivaAdmin(
    sourceTournamentId: string
  ): Promise<'CANCELED' | 'NOT_CANCELED' | 'UNKNOWN'> {
    if (!this.vivaAdminService) {
      return 'UNKNOWN';
    }

    try {
      const snapshot = await this.vivaAdminService.getExerciseStatus(sourceTournamentId);
      if (!snapshot) {
        return 'UNKNOWN';
      }
      return snapshot.canceled ? 'CANCELED' : 'NOT_CANCELED';
    } catch (error) {
      this.logger.warn(
        `Failed to resolve Viva admin canceled status for ${sourceTournamentId}: ${String(error)}`
      );
      return 'UNKNOWN';
    }
  }

  private matchesTournamentListFilters(
    tournament: Tournament,
    options?: TournamentListOptions
  ): boolean {
    const date = this.normalizePublicDate(options?.date);
    const fromTs = this.parseTournamentListBoundary(options?.from, 'start');
    const toTs = this.parseTournamentListBoundary(options?.to, 'end');
    const hasRangeFilter = Number.isFinite(fromTs) || Number.isFinite(toTs);

    if (!date && !hasRangeFilter) {
      return true;
    }

    const startsAt = Date.parse(tournament.startsAt ?? '');
    if (!Number.isFinite(startsAt)) {
      return false;
    }

    if (date) {
      if (this.formatPublicDateKey(new Date(startsAt)) !== date) {
        return false;
      }

      const now = options?.now ?? new Date();
      if (
        date === this.formatPublicDateKey(now)
        && this.isTournamentPastForSchedule(tournament, now)
      ) {
        return false;
      }

      return true;
    }

    if (typeof fromTs === 'number' && startsAt < fromTs) {
      return false;
    }
    if (typeof toTs === 'number' && startsAt > toTs) {
      return false;
    }
    if (typeof fromTs === 'number' && typeof toTs === 'number' && fromTs > toTs) {
      return false;
    }
    return true;
  }

  private ensureTournamentVisibleForUser(
    tournament: Tournament,
    user?: RequestUser,
    permission: 'tournaments:read' | 'tournaments:write' = 'tournaments:read'
  ): void {
    if (this.isTournamentVisibleForUser(tournament, user, permission)) {
      return;
    }
    throw new NotFoundException('Tournament not found');
  }

  private isTournamentVisibleForUser(
    tournament: Tournament,
    user?: RequestUser,
    permission: 'tournaments:read' | 'tournaments:write' = 'tournaments:read'
  ): boolean {
    const permissionScope = getStationScopeForPermission(user, permission);
    if (permissionScope === null) {
      return true;
    }
    const stationIds = permissionScope
      .map((stationId) => this.normalizeFilterValue(stationId))
      .filter((stationId): stationId is string => Boolean(stationId));
    const candidates = [
      this.normalizeFilterValue(tournament.studioId),
      this.normalizeFilterValue(tournament.studioName),
      this.normalizeFilterValue(tournament.locationName),
      this.normalizeFilterValue(tournament.courtName)
    ].filter((value): value is string => Boolean(value));
    return candidates.length > 0 && stationIds.some((stationId) => candidates.includes(stationId));
  }

  private isTournamentPublishedForPublicSignupList(tournament: Tournament): boolean {
    const status = String(tournament.rawStatus ?? tournament.status).trim().toUpperCase();
    const sourceSnapshot = tournament.details?.sourceTournamentSnapshot;
    const sourceStatus = sourceSnapshot && typeof sourceSnapshot === 'object'
      ? String(
          (sourceSnapshot as Record<string, unknown>).rawStatus
          ?? (sourceSnapshot as Record<string, unknown>).status
          ?? ''
        ).trim().toUpperCase()
      : '';
    return Boolean(
      tournament.publicUrl
      && tournament.isPublic !== false
      && !PUBLIC_SIGNUP_CLOSED_STATUSES.has(status)
      && !PUBLIC_SIGNUP_CLOSED_STATUSES.has(sourceStatus)
    );
  }

  private matchesPublicTournamentFilters(
    tournament: CustomTournament,
    options: {
      stationIds: string[];
      includePast: boolean;
      forwardDays: number;
      date?: string;
    }
  ): boolean {
    if (tournament.isPublic === false) {
      return false;
    }

    if (this.isCanceledTournamentStatus(tournament.status)) {
      return false;
    }

    if (!options.includePast && tournament.status === TournamentStatus.FINISHED) {
      return false;
    }

    if (options.date && !this.isTournamentOnPublicDate(tournament, options.date)) {
      return false;
    }

    if (
      !options.date
      && !options.includePast
      && !this.isTournamentWithinPublicForwardWindow(tournament, options.forwardDays)
    ) {
      return false;
    }

    if (options.stationIds.length === 0) {
      return true;
    }

    const candidates = [
      this.normalizeFilterValue(tournament.studioId),
      this.normalizeFilterValue(tournament.studioName)
    ].filter((value): value is string => Boolean(value));
    if (candidates.length === 0) {
      return false;
    }

    return options.stationIds.some((stationId) => candidates.includes(stationId));
  }

  private isTournamentWithinPublicForwardWindow(
    tournament: CustomTournament,
    forwardDays = PUBLIC_TOURNAMENTS_FORWARD_DAYS
  ): boolean {
    const startsAt = Date.parse(tournament.startsAt ?? '');
    if (!Number.isFinite(startsAt)) {
      return false;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const end = new Date(today);
    end.setDate(end.getDate() + forwardDays - 1);
    end.setHours(23, 59, 59, 999);

    return startsAt >= today.getTime() && startsAt <= end.getTime();
  }

  private isTournamentOnPublicDate(tournament: CustomTournament, date: string): boolean {
    const startsAt = Date.parse(tournament.startsAt ?? '');
    if (!Number.isFinite(startsAt)) {
      return false;
    }
    return this.formatPublicDateKey(new Date(startsAt)) === date;
  }

  private isTournamentPastForSchedule(tournament: Tournament, now: Date): boolean {
    const endsAt = Date.parse(tournament.endsAt ?? '');
    if (Number.isFinite(endsAt)) {
      return endsAt <= now.getTime();
    }

    const startsAt = Date.parse(tournament.startsAt ?? '');
    return Number.isFinite(startsAt) && startsAt <= now.getTime();
  }

  private comparePublicTournaments(left: CustomTournament, right: CustomTournament): number {
    const leftStartsAt = Date.parse(left.startsAt ?? '');
    const rightStartsAt = Date.parse(right.startsAt ?? '');
    const leftRank = Number.isFinite(leftStartsAt) ? leftStartsAt : Number.MAX_SAFE_INTEGER;
    const rightRank = Number.isFinite(rightStartsAt)
      ? rightStartsAt
      : Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    return String(left.name ?? '').localeCompare(String(right.name ?? ''), 'ru');
  }

  private enrichSourceTournament(
    tournament: Tournament,
    customTournament?: CustomTournament,
    options?: {
      sourceParticipantStateAuthoritative?: boolean;
      preserveCustomDetails?: boolean;
    }
  ): Tournament {
    const sourceTournamentSnapshot = this.buildSourceTournamentSnapshot(tournament);

    if (!customTournament) {
      return {
        ...tournament,
        details: {
          sourceTournamentSnapshot
        },
        exerciseId: this.resolveTournamentExerciseId(tournament),
        linkedCustomTournamentId: undefined,
        publicUrl: undefined,
        slug: undefined,
        tournamentType: tournament.tournamentType,
        accessLevels: undefined,
        gender: undefined,
        maxPlayers: tournament.maxPlayers,
        participants: tournament.participants,
        participantsCount: tournament.participantsCount,
        paidParticipantsCount: tournament.paidParticipantsCount,
        waitlist: tournament.waitlist,
        waitlistCount: undefined,
        allowedManagerPhones: undefined,
        skin: undefined,
        mechanics: this.buildDefaultTournamentMechanics({
          tournamentType: tournament.tournamentType,
          maxPlayers: tournament.maxPlayers
        }),
        changeLog: []
      };
    }

    const mergedCustomTournament = this.mergeCustomWithSourceTournament(
      customTournament,
      tournament,
      options
    );

    return {
      ...tournament,
      name: mergedCustomTournament.name,
      status: mergedCustomTournament.status,
      rawStatus: mergedCustomTournament.rawStatus ?? mergedCustomTournament.status,
      exerciseId: mergedCustomTournament.exerciseId ?? this.resolveTournamentExerciseId(tournament),
      details: {
        ...(options?.preserveCustomDetails
          && mergedCustomTournament.details
          && typeof mergedCustomTournament.details === 'object'
          ? mergedCustomTournament.details
          : {}),
        sourceTournamentSnapshot
      },
      linkedCustomTournamentId: mergedCustomTournament.id,
      sourceTournamentId: mergedCustomTournament.sourceTournamentId,
      slug: mergedCustomTournament.slug,
      publicUrl: mergedCustomTournament.publicUrl,
      isPublic: mergedCustomTournament.isPublic,
      tournamentType: mergedCustomTournament.tournamentType,
      accessLevels: mergedCustomTournament.accessLevels,
      gender: mergedCustomTournament.gender,
      maxPlayers: mergedCustomTournament.maxPlayers,
      participants: mergedCustomTournament.participants,
      participantsCount: mergedCustomTournament.participantsCount,
      paidParticipantsCount: mergedCustomTournament.paidParticipantsCount,
      waitlist: mergedCustomTournament.waitlist,
      waitlistCount: mergedCustomTournament.waitlistCount,
      allowedManagerPhones: mergedCustomTournament.allowedManagerPhones,
      publicationCommunityIds: mergedCustomTournament.publicationCommunityIds,
      skin: mergedCustomTournament.skin,
      pricePopover: mergedCustomTournament.pricePopover,
      hasFriendlySubscriptionTag: mergedCustomTournament.hasFriendlySubscriptionTag,
      summerSubscriptionOffer: mergedCustomTournament.summerSubscriptionOffer,
      pricingSnapshotStatus: mergedCustomTournament.pricingSnapshotStatus,
      pricingSnapshotUpdatedAt: mergedCustomTournament.pricingSnapshotUpdatedAt,
      pricingSnapshotVersion: mergedCustomTournament.pricingSnapshotVersion
    };
  }

  private toTournamentListItem(tournament: CustomTournament): Tournament {
    return {
      ...this.ensureTournamentDefaults(tournament),
      details: this.publicTournamentDetails(tournament.details),
      linkedCustomTournamentId: tournament.id,
      sourceTournamentId: tournament.sourceTournamentId
    };
  }

  private async toTournamentListItemWithLiveSourceStatus(
    tournament: CustomTournament
  ): Promise<Tournament> {
    const base = this.toTournamentListItem(tournament);
    if (!tournament.sourceTournamentId) {
      return base;
    }

    const sourceTournament = await this.findSourceTournamentByIdSafe(tournament.sourceTournamentId);
    if (!sourceTournament) {
      return base;
    }

    return {
      ...base,
      exerciseId:
        sourceTournament.exerciseId
        ?? base.exerciseId
        ?? this.resolveTournamentExerciseId(sourceTournament),
      status: sourceTournament.status,
      rawStatus: sourceTournament.rawStatus ?? base.rawStatus,
      startsAt: sourceTournament.startsAt ?? base.startsAt,
      endsAt: sourceTournament.endsAt ?? base.endsAt,
      participants: sourceTournament.participants ?? base.participants,
      participantsCount: sourceTournament.participantsCount ?? base.participantsCount,
      trainerAvatarUrl: sourceTournament.trainerAvatarUrl ?? base.trainerAvatarUrl,
      details: {
        ...(base.details ?? {}),
        sourceTournamentSnapshot: this.buildSourceTournamentSnapshot(sourceTournament)
      }
    };
  }

  private publicTournamentDetails(details: Tournament['details']): Tournament['details'] {
    if (!details) return details;
    const result = { ...details };
    const source = this.toRecord(details.booking);
    if (source) {
      const booking = { ...source };
      // Durable owner commands and receipts contain private payment/identity data.
      delete booking.pendingJoinPayments;
      result.booking = booking;
    }
    const rawSnapshot = this.toRecord(details.sourceTournamentSnapshot);
    const snapshot = rawSnapshot && this.withoutSnapshotLevels(rawSnapshot);
    if (snapshot) result.sourceTournamentSnapshot = snapshot;
    if (Array.isArray(snapshot?.participants)) {
      result.sourceTournamentSnapshot = { ...snapshot, participants: snapshot.participants.map((row) => {
        const participant = this.toRecord(row);
        if (!participant) return row;
        const { vivaBookingId, ...display } = participant;
        return display;
      }) };
    }
    return result;
  }

  private toLkCompatibleTournament(tournament: Tournament): Tournament {
    return {
      ...tournament,
      details: this.publicTournamentDetails(tournament.details),
      format: this.pickString(tournament.format) ?? this.pickString(tournament.tournamentType) ?? undefined,
      participants: Array.isArray(tournament.participants)
        ? tournament.participants.map((participant) => this.toLkCompatibleParticipant(participant))
        : tournament.participants,
      waitlist: Array.isArray(tournament.waitlist)
        ? tournament.waitlist.map((participant) => this.toLkCompatibleParticipant(participant))
        : tournament.waitlist
    };
  }

  private toLkCompatibleParticipant(participant: TournamentParticipant): TournamentParticipant {
    const levelLabel = this.pickString(participant.levelLabel)
      ?? this.pickString(participant.level)
      ?? this.pickString(participant.ratingLabel)
      ?? this.pickString(participant.rating);
    const avatarUrl = this.pickNullableString(participant.avatarUrl)
      ?? this.pickNullableString(participant.avatar)
      ?? this.pickNullableString(participant.photo);

    const { vivaBookingId, ...display } = participant;
    return {
      ...display,
      levelLabel: levelLabel ?? undefined,
      level: levelLabel ?? undefined,
      ratingLabel: levelLabel ?? undefined,
      rating: levelLabel ?? undefined,
      avatarUrl: avatarUrl ?? undefined,
      avatar: avatarUrl ?? undefined,
      photo: avatarUrl ?? undefined
    };
  }

  private async enrichTournamentParticipantsForLk(tournament: Tournament): Promise<Tournament> {
    const participants = Array.isArray(tournament.participants)
      ? await Promise.all(
          tournament.participants.map((participant) =>
            this.enrichTournamentParticipantWithViva(participant)
          )
        )
      : tournament.participants;
    const waitlist = Array.isArray(tournament.waitlist)
      ? await Promise.all(
          tournament.waitlist.map((participant) =>
            this.enrichTournamentParticipantWithViva(participant)
          )
        )
      : tournament.waitlist;

    return this.toLkCompatibleTournament({
      ...tournament,
      participants,
      waitlist
    });
  }

  private async createOrUpdateCustomTournamentFromSource(
    sourceTournament: Tournament,
    mutation: Partial<CreateCustomTournamentMutation>
  ): Promise<CustomTournament> {
    const existing = await this.tournamentsPersistence.findCustomTournamentBySourceTournamentId(
      sourceTournament.id
    );
    const normalizedMutation = this.buildCreateMutation(sourceTournament, mutation);
    if (existing) {
      // A repeated import is not an implicit rule edit or roster replacement. Do not copy a
      // stale snapshot here: updateCustom reads the current rule and fences roster additions.
      return this.updateExistingFromCreate(existing.id, {
        ...normalizedMutation,
        accessLevels: mutation.accessLevels,
        levelTolerance: mutation.levelTolerance,
        gender: mutation.gender,
        participants: mutation.participants,
        waitlist: mutation.waitlist
      });
    }
    await this.checkRosterAdditions({ ...normalizedMutation,
      id: sourceTournament.id, participants: sourceTournament.participants ?? [], waitlist: [],
      accessLevels: normalizedMutation.accessLevels ?? [], levelTolerance: normalizedMutation.levelTolerance ?? 0
    }, { participants: mutation.participants, waitlist: mutation.waitlist });

    const created = await this.tournamentsPersistence.createCustomTournament(normalizedMutation);
    const withSnapshot = await this.rebuildPersistedPricingSnapshot(created, {
      sourceTournament
    });
    const hydrated = this.mergeCustomWithSourceTournament(withSnapshot, sourceTournament);
    this.invalidatePublicDirectoryCache();
    await this.publishTournamentToSelectedCommunities(hydrated, normalizedMutation.actor);
    return hydrated;
  }

  private parseVivaTournamentLink(rawUrl: string): ParsedVivaTournamentLink {
    const normalized = this.pickString(rawUrl);
    if (!normalized) {
      throw new BadRequestException('Ссылка Viva не указана.');
    }

    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      throw new BadRequestException(
        'Некорректная ссылка Viva. Ожидается формат https://cabinet.vivacrm.ru/schedule/{studioId}/exercise/{exerciseId}?date=YYYY-MM-DD'
      );
    }

    if (!/(\.|^)vivacrm\.ru$/i.test(parsed.hostname)) {
      throw new BadRequestException(
        'Ссылка должна вести на cabinet.vivacrm.ru с маршрутом schedule/.../exercise/...'
      );
    }

    const pathParts = parsed.pathname
      .split('/')
      .map((part) => String(part || '').trim())
      .filter(Boolean);
    const scheduleIndex = pathParts.findIndex((part) => part.toLowerCase() === 'schedule');
    const exerciseIndex = pathParts.findIndex(
      (part, index) => index > scheduleIndex && part.toLowerCase() === 'exercise'
    );

    const studioId = scheduleIndex >= 0 ? this.pickString(pathParts[scheduleIndex + 1]) : undefined;
    const exerciseId = exerciseIndex >= 0 ? this.pickString(pathParts[exerciseIndex + 1]) : undefined;
    if (!studioId || !exerciseId) {
      throw new BadRequestException(
        'Не удалось извлечь studioId/exerciseId из ссылки Viva. Ожидается /schedule/{studioId}/exercise/{exerciseId}'
      );
    }

    return {
      originalUrl: parsed.toString(),
      studioId,
      exerciseId,
      date: this.normalizePublicDate(parsed.searchParams.get('date') ?? undefined)
    };
  }

  private applyVivaLinkFallbackToSourceTournament(
    sourceTournament: Tournament,
    parsedLink: ParsedVivaTournamentLink
  ): Tournament {
    const startsAt =
      sourceTournament.startsAt
      ?? this.resolveVivaLinkDateTime(parsedLink.date, undefined, 'start');
    const endsAt =
      sourceTournament.endsAt
      ?? this.resolveVivaLinkDateTime(parsedLink.date, undefined, 'end');
    return {
      ...sourceTournament,
      studioId: this.pickString(sourceTournament.studioId) ?? parsedLink.studioId,
      startsAt: startsAt ?? undefined,
      endsAt: endsAt ?? undefined
    };
  }

  private async buildFallbackSourceTournamentFromVivaLink(
    parsedLink: ParsedVivaTournamentLink
  ): Promise<Tournament> {
    const adminSnapshot = await this.resolveVivaExerciseStatusFromAdmin(parsedLink.exerciseId);
    const participants = await this.resolveVivaExerciseParticipantsFromAdmin(parsedLink.exerciseId);
    const startsAt = this.resolveVivaLinkDateTime(parsedLink.date, adminSnapshot?.timeFrom, 'start');
    const endsAt = this.resolveVivaLinkDateTime(parsedLink.date, adminSnapshot?.timeTo, 'end');
    const status = this.resolveFallbackVivaTournamentStatus({
      adminSnapshot,
      startsAt,
      endsAt,
      date: parsedLink.date
    });
    const fallbackNameSuffix = parsedLink.date ?? parsedLink.exerciseId.slice(0, 8);

    return {
      id: parsedLink.exerciseId,
      source: 'VIVA',
      exerciseId: parsedLink.exerciseId,
      name: `Турнир Viva ${fallbackNameSuffix}`,
      status,
      rawStatus: this.pickString(adminSnapshot?.rawStatus) ?? undefined,
      studioId: parsedLink.studioId,
      startsAt: startsAt ?? undefined,
      endsAt: endsAt ?? undefined,
      maxPlayers: Math.max(8, participants.length || 0),
      participants: participants.length > 0 ? participants : undefined,
      participantsCount: participants.length > 0 ? participants.length : undefined
    };
  }

  private async resolveVivaExerciseStatusFromAdmin(
    exerciseId: string
  ): Promise<VivaExerciseStatusSnapshot | null> {
    if (!this.vivaAdminService) {
      return null;
    }

    try {
      return await this.vivaAdminService.getExerciseStatus(exerciseId);
    } catch (error) {
      this.logger.warn(
        `Failed to load Viva admin exercise status for ${exerciseId}: ${String(error)}`
      );
      return null;
    }
  }

  private async resolveVivaExerciseParticipantsFromAdmin(
    exerciseId: string
  ): Promise<TournamentParticipant[]> {
    if (!this.vivaAdminService) {
      return [];
    }

    try {
      const records = await this.vivaAdminService.listExerciseBookings(exerciseId);
      return this.normalizeVivaAdminBookingParticipants(records);
    } catch (error) {
      this.logger.warn(
        `Failed to load Viva admin exercise participants for ${exerciseId}: ${String(error)}`
      );
      return [];
    }
  }

  private normalizeVivaAdminBookingParticipants(
    records: Record<string, unknown>[]
  ): TournamentParticipant[] {
    const seen = new Set<string>();
    return (Array.isArray(records) ? records : [])
      .map((item, index) => {
        const record = this.toRecord(item) ?? {};
        const client =
          this.toRecord(record.client)
          ?? this.toRecord(record.participant)
          ?? this.toRecord(record.visitor)
          ?? this.toRecord(record.guest)
          ?? {};
        const phone = this.normalizePhone(
          record.clientPhone
          ?? record.phone
          ?? record.phoneNumber
          ?? record.client_phone
          ?? record.phone_number
          ?? client.phone
          ?? client.phoneNumber
          ?? client.clientPhone
          ?? client.phone_number
          ?? client.mobile
        ) ?? undefined;
        const name =
          this.pickString(
            record.clientName
            ?? record.name
            ?? record.fullName
            ?? record.client_name
            ?? client.name
            ?? client.fullName
            ?? client.full_name
            ?? client.displayName
          )
          ?? phone
          ?? `Участник ${index + 1}`;
        const avatarUrl = this.pickNullableString(
          record.avatarUrl
          ?? record.avatar_url
          ?? record.photo
          ?? client.avatarUrl
          ?? client.avatar_url
          ?? client.photo
        );
        const participant: TournamentParticipant = {
          name,
          phone,
          avatarUrl: avatarUrl ?? undefined,
          status: 'REGISTERED',
          paymentStatus: this.resolveVivaAdminPaymentStatus(record, client)
        };

        const key = this.buildParticipantKey(participant);
        if (seen.has(key)) {
          return null;
        }
        seen.add(key);
        return participant;
      })
      .filter((item): item is TournamentParticipant => Boolean(item));
  }

  private resolveVivaAdminPaymentStatus(
    record: Record<string, unknown>,
    client: Record<string, unknown>
  ): TournamentPaymentStatus | undefined {
    const paidFlagCandidates = [
      record.paid,
      record.isPaid,
      record.paymentConfirmed,
      client.paid,
      client.isPaid
    ];
    if (paidFlagCandidates.some((value) => value === true || String(value).trim() === '1')) {
      return 'PAID';
    }

    const statusText = [
      this.pickString(record.paymentStatus),
      this.pickString(record.payment_status),
      this.pickString(record.status),
      this.pickString(record.bookingStatus),
      this.pickString(record.booking_status)
    ]
      .filter((value): value is string => Boolean(value))
      .join(' ')
      .toUpperCase();
    if (!statusText) {
      return undefined;
    }
    if (
      /PAID|PAYED|SUCCESS|SOLD|ОПЛАЧ/.test(statusText)
      && !/UNPAID|НЕОПЛАЧ|NOT_PAID/.test(statusText)
    ) {
      return 'PAID';
    }
    if (/UNPAID|НЕОПЛАЧ|NOT_PAID|AWAIT/.test(statusText)) {
      return 'UNPAID';
    }
    return undefined;
  }

  private resolveFallbackVivaTournamentStatus(input: {
    adminSnapshot: VivaExerciseStatusSnapshot | null;
    startsAt?: string;
    endsAt?: string;
    date?: string;
  }): TournamentStatus {
    if (input.adminSnapshot?.canceled) {
      return TournamentStatus.CANCELED;
    }

    const nowTs = Date.now();
    const startsAtTs = Date.parse(input.startsAt ?? '');
    const endsAtTs = Date.parse(input.endsAt ?? '');

    if (Number.isFinite(startsAtTs) && Number.isFinite(endsAtTs) && endsAtTs < nowTs) {
      return TournamentStatus.FINISHED;
    }
    if (Number.isFinite(startsAtTs) && startsAtTs <= nowTs) {
      return TournamentStatus.RUNNING;
    }

    if (input.date && input.date < this.formatPublicDateKey(new Date())) {
      return TournamentStatus.FINISHED;
    }
    return TournamentStatus.REGISTRATION;
  }

  private resolveVivaLinkDateTime(
    dateKey: string | undefined,
    rawDateTime: unknown,
    mode: 'start' | 'end'
  ): string | undefined {
    const text = this.pickString(rawDateTime);
    const fallbackTime = mode === 'start' ? '00:00:00' : '23:59:59';
    if (!text) {
      return dateKey ? `${dateKey}T${fallbackTime}` : undefined;
    }

    const normalized = this.normalizeTournamentListDateTime(text);
    if (normalized) {
      const normalizedDate = this.normalizePublicDate(normalized);
      if (normalizedDate) {
        return `${normalizedDate}T${fallbackTime}`;
      }
      return normalized;
    }

    const composed = this.composeDateTimeFromDateAndClock(dateKey, text);
    if (composed) {
      return composed;
    }

    return dateKey ? `${dateKey}T${fallbackTime}` : undefined;
  }

  private composeDateTimeFromDateAndClock(
    dateKey: string | undefined,
    clockValue: string
  ): string | undefined {
    if (!dateKey) {
      return undefined;
    }
    const match = clockValue.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) {
      return undefined;
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3] ?? '0');
    if (
      !Number.isFinite(hours)
      || !Number.isFinite(minutes)
      || !Number.isFinite(seconds)
      || hours < 0
      || hours > 23
      || minutes < 0
      || minutes > 59
      || seconds < 0
      || seconds > 59
    ) {
      return undefined;
    }
    return [
      dateKey,
      'T',
      String(hours).padStart(2, '0'),
      ':',
      String(minutes).padStart(2, '0'),
      ':',
      String(seconds).padStart(2, '0')
    ].join('');
  }

  private buildCreateMutation(
    sourceTournament: Tournament,
    mutation: Partial<CreateCustomTournamentMutation>
  ): CreateCustomTournamentMutation {
    return {
      sourceTournamentId: sourceTournament.id,
      sourceTournamentSnapshot: this.buildSourceTournamentSnapshot(sourceTournament),
      exerciseId: this.resolveTournamentExerciseId(sourceTournament),
      name: this.pickString(mutation.name) ?? sourceTournament.name,
      status: mutation.status ?? TournamentStatus.REGISTRATION,
      startsAt: this.pickString(mutation.startsAt) ?? sourceTournament.startsAt,
      endsAt: this.pickString(mutation.endsAt) ?? sourceTournament.endsAt,
      tournamentType:
        this.pickString(mutation.tournamentType) ?? sourceTournament.tournamentType ?? 'AMERICANO',
      isPublic: mutation.isPublic !== undefined ? mutation.isPublic : sourceTournament.isPublic !== false,
      accessLevels: Array.isArray(mutation.accessLevels) ? mutation.accessLevels : [],
      ...(mutation.levelTolerance !== undefined ? { levelTolerance: mutation.levelTolerance } : {}),
      gender: mutation.gender ?? 'MIXED',
      maxPlayers: Number(mutation.maxPlayers || 0) || Number(sourceTournament.maxPlayers || 0) || 8,
      participants: Array.isArray(mutation.participants)
        ? mutation.participants
        : Array.isArray(sourceTournament.participants)
          ? sourceTournament.participants
          : [],
      waitlist: Array.isArray(mutation.waitlist) ? mutation.waitlist : [],
      allowedManagerPhones: Array.isArray(mutation.allowedManagerPhones)
        ? mutation.allowedManagerPhones
        : [],
      publicationCommunityIds: Array.isArray(mutation.publicationCommunityIds)
        ? mutation.publicationCommunityIds
        : [],
      slug: this.pickString(mutation.slug) ?? undefined,
      studioId: this.pickString(mutation.studioId) ?? sourceTournament.studioId,
      studioName: this.pickString(mutation.studioName) ?? sourceTournament.studioName,
      courtName: this.pickString(mutation.courtName) ?? sourceTournament.courtName,
      locationName: this.pickString(mutation.locationName) ?? sourceTournament.locationName,
      trainerId: this.pickString(mutation.trainerId) ?? sourceTournament.trainerId,
      trainerName: this.pickString(mutation.trainerName) ?? sourceTournament.trainerName,
      trainerAvatarUrl:
        mutation.trainerAvatarUrl !== undefined
          ? mutation.trainerAvatarUrl
          : sourceTournament.trainerAvatarUrl ?? null,
      exerciseTypeId: sourceTournament.exerciseTypeId,
      mechanics:
        mutation.mechanics
        ?? this.buildDefaultTournamentMechanics({
          tournamentType:
            this.pickString(mutation.tournamentType) ?? sourceTournament.tournamentType,
          maxPlayers: Number(mutation.maxPlayers || 0) || Number(sourceTournament.maxPlayers || 0) || 8
        }),
      actor: mutation.actor,
      skin: mutation.skin ?? {
        title: sourceTournament.name,
        subtitle: sourceTournament.studioName,
        description: sourceTournament.tournamentType,
        ctaLabel: 'Записаться'
      }
    };
  }

  private async updateExistingFromCreate(
    id: string,
    mutation: Partial<CreateCustomTournamentMutation>
  ): Promise<CustomTournament> {
    return this.updateCustom(id, {
      exerciseId: mutation.exerciseId,
      name: mutation.name,
      status: mutation.status,
      startsAt: mutation.startsAt,
      endsAt: mutation.endsAt,
      tournamentType: mutation.tournamentType,
      isPublic: mutation.isPublic,
      accessLevels: mutation.accessLevels,
      ...(mutation.levelTolerance !== undefined ? { levelTolerance: mutation.levelTolerance } : {}),
      gender: mutation.gender,
      maxPlayers: mutation.maxPlayers,
      participants: mutation.participants,
      waitlist: mutation.waitlist,
      allowedManagerPhones: mutation.allowedManagerPhones,
      publicationCommunityIds: mutation.publicationCommunityIds,
      slug: mutation.slug,
      studioId: mutation.studioId,
      studioName: mutation.studioName,
      courtName: mutation.courtName,
      locationName: mutation.locationName,
      trainerId: mutation.trainerId,
      trainerName: mutation.trainerName,
      trainerAvatarUrl: mutation.trainerAvatarUrl,
      exerciseTypeId: mutation.exerciseTypeId,
      skin: mutation.skin,
      mechanics: mutation.mechanics,
      actor: mutation.actor
    }, {
      rebuildPricingSnapshot: true
    });
  }

  private buildSourceTournamentSnapshot(
    sourceTournament: Tournament
  ): Record<string, unknown> {
    return {
      id: sourceTournament.id,
      exerciseId: sourceTournament.exerciseId,
      source: sourceTournament.source,
      name: sourceTournament.name,
      status: sourceTournament.status,
      startsAt: sourceTournament.startsAt,
      endsAt: sourceTournament.endsAt,
      studioId: sourceTournament.studioId,
      studioName: sourceTournament.studioName,
      courtName: sourceTournament.courtName,
      locationName: sourceTournament.locationName,
      trainerId: sourceTournament.trainerId,
      trainerName: sourceTournament.trainerName,
      trainerAvatarUrl: sourceTournament.trainerAvatarUrl,
      exerciseTypeId: sourceTournament.exerciseTypeId,
      tournamentType: sourceTournament.tournamentType,
      maxPlayers: sourceTournament.maxPlayers,
      participants: sourceTournament.participants,
      participantsCount: sourceTournament.participantsCount
    };
  }

  private async rebuildPersistedPricingSnapshot(
    tournament: CustomTournament,
    options?: {
      sourceTournament?: Tournament;
    }
  ): Promise<CustomTournament> {
    let sourceTournament = options?.sourceTournament;
    let workingTournament = sourceTournament
      ? this.mergeCustomWithSourceTournament(tournament, sourceTournament)
      : tournament;

    if (!this.resolveTournamentExerciseId(workingTournament) && workingTournament.sourceTournamentId) {
      sourceTournament =
        sourceTournament
        ?? (await this.findSourceTournamentByIdSafe(workingTournament.sourceTournamentId)) ?? undefined;
      if (sourceTournament) {
        workingTournament = this.mergeCustomWithSourceTournament(tournament, sourceTournament);
      }
    }

    const mutation = await this.buildPricingSnapshotMutation(workingTournament);
    const persisted = await this.tournamentsPersistence.updateCustomTournament(
      tournament.id,
      mutation
    );
    if (!persisted) {
      return workingTournament;
    }

    return sourceTournament
      ? this.mergeCustomWithSourceTournament(persisted, sourceTournament)
      : persisted;
  }

  private async buildPricingSnapshotMutation(
    tournament: CustomTournament
  ): Promise<UpdateCustomTournamentMutation> {
    const exerciseId = this.resolveTournamentExerciseId(tournament);
    const hadPersistedSnapshot = this.hasPersistedPricingSnapshot(this.withCurrentPricing(tournament));

    try {
      const snapshot = await this.buildTournamentPricingSnapshot(tournament, exerciseId);
      const pricingSnapshotUpdatedAt = new Date().toISOString();
      this.logPricingSnapshotBuildSuccess({
        tournamentId: tournament.id,
        exerciseId,
        source: snapshot.source,
        ordinaryProductsCount: snapshot.ordinaryProductsCount,
        hasSummerOffer: snapshot.hasFriendlySubscriptionTag
      });
      return {
        ...(exerciseId ? { exerciseId } : {}),
        pricePopover: snapshot.pricePopover ?? null,
        hasFriendlySubscriptionTag: snapshot.hasFriendlySubscriptionTag,
        summerSubscriptionOffer: snapshot.summerSubscriptionOffer ?? null,
        pricingSnapshotStatus: 'READY',
        pricingSnapshotUpdatedAt,
        pricingSnapshotVersion: TOURNAMENT_PRICING_SNAPSHOT_VERSION
      };
    } catch (error) {
      const pricingSnapshotStatus: TournamentPricingSnapshotStatus =
        hadPersistedSnapshot ? 'STALE' : 'MISSING';
      this.logPricingSnapshotBuildFailed({
        tournamentId: tournament.id,
        exerciseId,
        status: pricingSnapshotStatus,
        error: String(error)
      });
      return {
        ...(exerciseId ? { exerciseId } : {}),
        ...(
          hadPersistedSnapshot
            ? {}
            : {
                pricePopover: null,
                pricingSnapshotUpdatedAt: null,
                pricingSnapshotVersion: null,
                hasFriendlySubscriptionTag: false,
                summerSubscriptionOffer: null
              }
        ),
        pricingSnapshotStatus
      };
    }
  }

  private async buildTournamentPricingSnapshot(
    tournament: CustomTournament,
    exerciseId?: string
  ): Promise<{
    source: 'BOOKING' | 'VIVA' | 'CUSTOM_PRICE_FALLBACK';
    ordinaryProductsCount: number;
    pricePopover?: TournamentPricePopover;
    hasFriendlySubscriptionTag: boolean;
    summerSubscriptionOffer?: TournamentSummerSubscriptionOffer;
  }> {
    const booking = this.resolveBookingConfig(tournament);
    const hasCustomPricing = Boolean(this.parseMoneyAmount(tournament.skin?.priceLabel));
    const localOptions = Array.isArray(booking.purchaseOptions) ? booking.purchaseOptions : [];

    let source: 'BOOKING' | 'VIVA' | 'CUSTOM_PRICE_FALLBACK' = 'BOOKING';
    let liveOptions: TournamentPurchaseOption[] = [];
    let liveCatalogError: unknown;

    if (exerciseId && (localOptions.length === 0 || hasCustomPricing)) {
      try {
        liveOptions = await this.fetchVivaJoinPurchaseOptions(tournament, {
          snapshot: true,
          throwOnError: true
        });
        if (liveOptions.length > 0) {
          source = 'VIVA';
        }
      } catch (error) {
        liveCatalogError = error;
      }
    }

    const mergedOptions = this.mergePricingSnapshotPurchaseOptions(localOptions, liveOptions);
    if (mergedOptions.length === 0 && liveCatalogError && !hasCustomPricing) {
      throw liveCatalogError;
    }

    let options = mergedOptions;
    if (hasCustomPricing) {
      const customFallbackOptions = this.buildCustomPricingFallbackPurchaseOptions(tournament);
      const promoOnlyOptions = mergedOptions.filter((option) =>
        this.isSummerPromoOnlyPurchaseOption(option)
      );
      options = [...customFallbackOptions, ...promoOnlyOptions];
      if (customFallbackOptions.length > 0) {
        source = 'CUSTOM_PRICE_FALLBACK';
      }
    } else if (options.length === 0 && liveCatalogError) {
      throw liveCatalogError;
    }

    const pricedOptions = this.applyTournamentEnergyPurchasePricing(tournament, options);
    const summerOption =
      pricedOptions.find((option) => this.isSummerPromoOnlyPurchaseOption(option)) ?? null;
    const ordinaryOptions = pricedOptions.filter((option) =>
      this.isOrdinaryPricingSnapshotPurchaseOption(option)
    );
    const pricePopover =
      ordinaryOptions.length > 0
        ? this.buildTournamentPricePopover(ordinaryOptions)
        : undefined;

    return {
      source,
      ordinaryProductsCount: ordinaryOptions.length,
      pricePopover,
      hasFriendlySubscriptionTag: Boolean(summerOption),
      summerSubscriptionOffer: summerOption
        ? this.toSummerSubscriptionOffer(summerOption)
        : undefined
    };
  }

  private mergePricingSnapshotPurchaseOptions(
    localOptions: TournamentPurchaseOption[],
    liveOptions: TournamentPurchaseOption[]
  ): TournamentPurchaseOption[] {
    const merged = new Map<string, TournamentPurchaseOption>();
    localOptions.forEach((option, index) => {
      const key = this.pickString(option.id) ?? this.pickString(option.label) ?? `local-${index + 1}`;
      merged.set(key, option);
    });
    liveOptions.forEach((option, index) => {
      const key = this.pickString(option.id) ?? this.pickString(option.label) ?? `live-${index + 1}`;
      merged.set(key, {
        ...(merged.get(key) ?? {}),
        ...option
      });
    });
    return Array.from(merged.values());
  }

  private buildCustomPricingFallbackPurchaseOptions(
    tournament: CustomTournament
  ): TournamentPurchaseOption[] {
    const customPrice = this.parseMoneyAmount(tournament.skin?.priceLabel);
    if (!customPrice) {
      return [];
    }

    return [
      {
        id: 'custom-energy-fallback',
        label: 'Энергия 🎾',
        priceLabel: this.formatMoneyAmount(customPrice),
        productType: 'ONE_TIME'
      }
    ];
  }

  private buildTournamentPricePopover(
    options: TournamentPurchaseOption[]
  ): TournamentPricePopover {
    const rows = options.map((option) => ({
      id: option.id,
      label: option.label,
      value: this.buildPricingSnapshotRowValue(option)
    }));
    const cheapest = options
      .map((option) => ({
        option,
        amount: this.parseMoneyAmount(option.priceLabel, false)
      }))
      .filter((entry): entry is { option: TournamentPurchaseOption; amount: number } =>
        typeof entry.amount === 'number'
      )
      .sort((left, right) => left.amount - right.amount)[0];

    return {
      triggerLabel: cheapest?.option.priceLabel ?? rows[0]?.value ?? '—',
      rows
    };
  }

  private isOrdinaryPricingSnapshotPurchaseOption(
    option: TournamentPurchaseOption
  ): boolean {
    if (this.isSummerPromoOnlyPurchaseOption(option)) {
      return false;
    }

    return Boolean(this.parseMoneyAmount(option.priceLabel, false));
  }

  private isSummerPromoOnlyPurchaseOption(
    option: Pick<TournamentPurchaseOption, 'label' | 'id'>
  ): boolean {
    const haystack = [
      this.pickString(option.label),
      this.pickString(option.id)
    ]
      .filter((value): value is string => Boolean(value))
      .join(' ');
    return /лето\.?\s*падел\.?\s*спорт/i.test(haystack);
  }

  private toSummerSubscriptionOffer(
    option: TournamentPurchaseOption
  ): TournamentSummerSubscriptionOffer {
    return {
      id: option.id,
      label: option.label || TOURNAMENT_SUMMER_PROMO_LABEL,
      value: option.priceLabel
    };
  }

  private buildPricingSnapshotRowValue(option: TournamentPurchaseOption): string {
    const priceLabel = this.pickString(option.priceLabel) ?? '—';
    if (option.productType === 'ONE_TIME') {
      return `${priceLabel} / 1 посещение`;
    }

    const visitCount = this.extractPricingSnapshotVisitCount(option);
    if (visitCount !== undefined) {
      return visitCount === 1
        ? `${priceLabel} / 1 посещение`
        : `${priceLabel} / ${visitCount} посещ.`;
    }

    return priceLabel;
  }

  private extractPricingSnapshotVisitCount(
    option: Pick<TournamentPurchaseOption, 'label' | 'description'>
  ): number | undefined {
    const haystack = [
      this.pickString(option.label),
      this.pickString(option.description)
    ]
      .filter((value): value is string => Boolean(value))
      .join(' ');
    const match = haystack.match(/(?:^|[^\d])(\d{1,2})(?:\s*(?:посещ|visit|игр|games?))?/i);
    if (!match?.[1]) {
      return undefined;
    }

    const parsed = Number(match[1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  // A fallback row describes only the manual price that created it. An
  // unavailable catalog must never resurrect a removed override on read.
  private withCurrentPricing(tournament: CustomTournament): CustomTournament {
    if (this.parseMoneyAmount(tournament.skin?.priceLabel)
      || !tournament.pricePopover?.rows.some(row => row.id === 'custom-energy-fallback')) {
      return tournament;
    }
    return {
      ...tournament,
      pricePopover: undefined,
      hasFriendlySubscriptionTag: false,
      summerSubscriptionOffer: undefined,
      pricingSnapshotStatus: 'MISSING',
      pricingSnapshotUpdatedAt: undefined,
      pricingSnapshotVersion: undefined
    };
  }

  private hasPersistedPricingSnapshot(tournament: Pick<
    Tournament,
    | 'pricePopover'
    | 'summerSubscriptionOffer'
    | 'pricingSnapshotUpdatedAt'
    | 'pricingSnapshotVersion'
  >): boolean {
    return Boolean(
      tournament.pricePopover
      || tournament.summerSubscriptionOffer
      || tournament.pricingSnapshotUpdatedAt
      || tournament.pricingSnapshotVersion
    );
  }

  private resolveTournamentExerciseId(
    tournament: Partial<Tournament> | null | undefined
  ): string | undefined {
    const details = this.toRecord(tournament?.details) ?? {};
    const snapshot = this.toRecord(details.sourceTournamentSnapshot) ?? {};
    const rawBooking = this.toRecord(details.booking) ?? this.toRecord(details.joinFlow) ?? {};
    const rawViva = this.toRecord(rawBooking.viva) ?? {};
    const source = this.pickString(tournament?.source)?.toUpperCase();
    const snapshotSource = this.pickString(snapshot.source)?.toUpperCase();

    return (
      this.pickString(tournament?.exerciseId)
      ?? this.pickString(rawBooking.vivaExerciseId ?? rawBooking.exerciseId ?? rawViva.exerciseId)
      ?? this.pickString(snapshot.exerciseId)
      ?? this.pickString(tournament?.sourceTournamentId)
      ?? (
        source === 'VIVA' || snapshotSource === 'VIVA'
          ? this.pickString(snapshot.id) ?? this.pickString(tournament?.id)
          : undefined
      )
      ?? undefined
    );
  }

  private normalizePricingSnapshotStatus(
    value: unknown
  ): TournamentPricingSnapshotStatus | undefined {
    const normalized = this.pickString(value)?.toUpperCase();
    if (normalized === 'READY' || normalized === 'MISSING' || normalized === 'STALE') {
      return normalized;
    }
    return undefined;
  }

  private logPricingSnapshotBuildSuccess(input: {
    tournamentId: string;
    exerciseId?: string;
    source: 'BOOKING' | 'VIVA' | 'CUSTOM_PRICE_FALLBACK';
    ordinaryProductsCount: number;
    hasSummerOffer: boolean;
  }): void {
    this.logger.log(JSON.stringify({
      type: 'pricing_snapshot_build_success',
      tournamentId: input.tournamentId,
      exerciseId: input.exerciseId,
      source: input.source,
      ordinaryProductsCount: input.ordinaryProductsCount,
      hasSummerOffer: input.hasSummerOffer,
      pricingSnapshotVersion: TOURNAMENT_PRICING_SNAPSHOT_VERSION
    }));
  }

  private logPricingSnapshotBuildFailed(input: {
    tournamentId: string;
    exerciseId?: string;
    status: TournamentPricingSnapshotStatus;
    error: string;
  }): void {
    this.logger.warn(JSON.stringify({
      type: 'pricing_snapshot_build_failed',
      tournamentId: input.tournamentId,
      exerciseId: input.exerciseId,
      status: input.status,
      error: input.error
    }));
  }

  private recordPricingSnapshotMissingOnList(tournaments: Tournament[]): void {
    const missing = tournaments.filter((tournament) =>
      this.shouldTrackPricingSnapshotOnList(tournament)
      && this.normalizePricingSnapshotStatus(tournament.pricingSnapshotStatus) !== 'READY'
    );
    if (missing.length === 0) {
      return;
    }

    this.logger.warn(JSON.stringify({
      type: 'pricing_snapshot_missing_on_list',
      count: missing.length,
      tournamentIds: missing.map((tournament) => tournament.id),
      exerciseIds: missing
        .map((tournament) => this.resolveTournamentExerciseId(tournament))
        .filter((value): value is string => Boolean(value))
    }));
  }

  private shouldTrackPricingSnapshotOnList(tournament: Tournament): boolean {
    return Boolean(
      tournament.source === 'CUSTOM'
      || tournament.source === 'VIVA'
      || tournament.linkedCustomTournamentId
      || tournament.exerciseId
      || this.parseMoneyAmount(tournament.skin?.priceLabel)
    );
  }

  private ensurePersistenceEnabled(): void {
    if (!this.tournamentsPersistence.isEnabled()) {
      throw new InternalServerErrorException(
        'Custom tournaments require TOURNAMENTS_MONGODB_URI or MONGODB_URI'
      );
    }
  }

  private async requireCustomBySlug(slug: string): Promise<CustomTournament> {
    const tournament = await this.tournamentsPersistence.findCustomTournamentBySlug(slug);
    if (!tournament) {
      throw new NotFoundException(`Public tournament with slug ${slug} not found`);
    }
    return this.hydrateCustomTournament(tournament);
  }

  private async requireCustomByPublicRef(ref: string): Promise<CustomTournament> {
    const normalizedRef = this.pickString(ref);
    if (!normalizedRef) {
      throw new BadRequestException('Tournament id is required');
    }

    const byId = await this.findCustomTournamentByIdSafe(normalizedRef);
    if (byId) {
      return byId;
    }

    const bySourceId = await this.findCustomTournamentBySourceIdSafe(normalizedRef);
    if (bySourceId) {
      return bySourceId;
    }

    return this.requireCustomBySlug(normalizedRef);
  }

  private async requireCustomByPublicRefReadModel(ref: string): Promise<CustomTournament> {
    const normalizedRef = this.pickString(ref);
    if (!normalizedRef) {
      throw new BadRequestException('Tournament id is required');
    }

    const lookupOptions: TournamentReadModelLookupOptions = {
      markSourceSnapshotUnavailable: true
    };
    const byId = await this.findCustomTournamentByIdReadModelSafe(normalizedRef, lookupOptions);
    if (byId) {
      return byId;
    }

    const bySourceId = await this.findCustomTournamentBySourceIdReadModelSafe(
      normalizedRef,
      lookupOptions
    );
    if (bySourceId) {
      return bySourceId;
    }

    const byExerciseId = await this.findCustomTournamentByExerciseIdReadModelSafe(
      normalizedRef,
      lookupOptions
    );
    if (byExerciseId) {
      return byExerciseId;
    }

    const bySlug = await this.tournamentsPersistence.findCustomTournamentBySlug(normalizedRef);
    if (!bySlug) {
      throw new NotFoundException(`Public tournament with ref ${normalizedRef} not found`);
    }
    return this.mergeCustomWithPersistedSourceReadModel(bySlug, lookupOptions);
  }

  private async mergeCustomWithPersistedSourceReadModel(
    tournament: CustomTournament,
    options?: TournamentReadModelLookupOptions
  ): Promise<CustomTournament> {
    const embeddedSnapshot = this.getSourceTournamentSnapshot(tournament);
    const embeddedSource = this.pickString(embeddedSnapshot.source)?.toUpperCase();
    if (embeddedSource && embeddedSource !== 'VIVA') {
      return this.mergeCustomWithSourceTournament(tournament);
    }

    const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
    const exerciseId =
      this.pickString(tournament.exerciseId)
      ?? this.pickString(embeddedSnapshot.exerciseId);
    if (!sourceTournamentId && !exerciseId) {
      return this.mergeCustomWithSourceTournament(tournament);
    }

    try {
      const sourceTournaments = await this.listSourceTournaments({ readModelOnly: true });
      const currentSource = sourceTournaments.find((sourceTournament) =>
        sourceTournament.id === sourceTournamentId
        || sourceTournament.id === exerciseId
        || sourceTournament.exerciseId === sourceTournamentId
        || sourceTournament.exerciseId === exerciseId
      );
      if (!currentSource && options?.markSourceSnapshotUnavailable === true) {
        return this.markCustomSourceReadModelUnavailable(tournament);
      }
      return this.mergeCustomWithSourceTournament(tournament, currentSource, {
        sourceParticipantStateAuthoritative: false
      });
    } catch (error) {
      this.logger.warn(
        `Failed to refresh persisted source data for custom tournament ${tournament.id}: ${String(error)}`
      );
      if (options?.markSourceSnapshotUnavailable === true) {
        return this.markCustomSourceReadModelUnavailable(tournament);
      }
      return this.mergeCustomWithSourceTournament(tournament);
    }
  }

  private markCustomSourceReadModelUnavailable(
    tournament: CustomTournament
  ): CustomTournament {
    const merged = this.ensureTournamentDefaults(tournament);
    return {
      ...merged,
      details: {
        ...(merged.details && typeof merged.details === 'object' ? merged.details : {}),
        sourceReadModelUnavailable: true
      }
    };
  }

  private async hydrateCustomTournament(tournament: CustomTournament): Promise<CustomTournament> {
    if (!tournament.sourceTournamentId) {
      return this.ensureTournamentDefaults(tournament);
    }

    try {
      const sourceTournament = await this.findSourceTournamentById(tournament.sourceTournamentId);
      return this.mergeCustomWithSourceTournament(tournament, sourceTournament ?? undefined);
    } catch (error) {
      this.logger.warn(
        `Failed to hydrate source data for custom tournament ${tournament.id}: ${String(error)}`
      );
      return this.mergeCustomWithSourceTournament(tournament);
    }
  }

  private async hydrateCustomTournamentFromSourceMap(
    tournament: CustomTournament,
    sourceTournamentsById: Map<string, Tournament>
  ): Promise<CustomTournament> {
    if (!tournament.sourceTournamentId) {
      return this.ensureTournamentDefaults(tournament);
    }
    return this.mergeCustomWithSourceTournament(
      tournament,
      sourceTournamentsById.get(tournament.sourceTournamentId)
    );
  }

  private mergeCustomWithSourceTournament(
    tournament: CustomTournament,
    sourceTournament?: Tournament,
    options?: {
      sourceParticipantStateAuthoritative?: boolean;
      preserveCustomDetails?: boolean;
    }
  ): CustomTournament {
    const sourceTournamentSnapshot = sourceTournament
      ? this.buildSourceTournamentSnapshot(sourceTournament)
      : this.getSourceTournamentSnapshot(tournament);
    const sourceRoster = Array.isArray(sourceTournament?.participants)
      ? sourceTournament.participants
      : this.readSnapshotParticipants(sourceTournamentSnapshot);
    const customParticipants = Array.isArray(tournament.participants) ? tournament.participants : [];
    const reserved = this.getPendingJoinPayments(tournament).filter(payment =>
      payment.ownerSubscription && this.isCapacityHoldingPendingJoinPayment(payment));
    const paidFpr = this.completedFprBookings(tournament);
    const completedCopays = new Map([...this.completedCopayBookings(tournament), ...paidFpr]);
    const paidCopay = customParticipants.filter(p => p.paymentStatus === 'PAID' && completedCopays.has(p.id ?? ''));
    const sourceParticipants: TournamentParticipant[] = [];
    const emittedPaid = new Set<string>();
    for (const participant of sourceRoster) {
      const phone = this.normalizePhone(participant.phone);
      const bookingId = participant.vivaBookingId;
      if (!(bookingId && participant.paymentStatus === 'PAID') && reserved.some(payment => {
        const reservedBookingId = payment.copayBookingId ?? payment.providerBookingId;
        if (bookingId) return reservedBookingId === bookingId;
        if (payment.clientId && participant.id) return payment.clientId === participant.id;
        return Boolean(phone) && payment.phone === phone;
      })) continue;
      const settled = paidCopay.find(player => bookingId
        ? completedCopays.get(player.id ?? '') === bookingId
        : !paidFpr.has(player.id ?? '') && this.normalizePhone(player.phone) === phone);
      if (!settled) sourceParticipants.push(participant);
      else if (!emittedPaid.has(settled.id ?? '')) {
        emittedPaid.add(settled.id ?? '');
        sourceParticipants.push({ ...settled, name: settled.name === 'Player' ? participant.name : settled.name,
          avatarUrl: settled.avatarUrl ?? participant.avatarUrl });
      }
    }
    const hiddenCarriers = sourceRoster.length - sourceParticipants.length;
    const sourceParticipantsCount =
      this.pickNumber(sourceTournament?.participantsCount)
      ?? this.pickNumber(sourceTournamentSnapshot.participantsCount);
    const sourceProvidesParticipantState =
      options?.sourceParticipantStateAuthoritative !== false
      && this.isLiveVivaParticipantState(sourceTournament, sourceTournamentSnapshot);
    // A count without a roster cannot disprove a verified payment. A fresh
    // authoritative array (including an empty one) still owns cancellations.
    if (sourceProvidesParticipantState && !Array.isArray(sourceTournament?.participants)) {
      for (const player of paidCopay) {
        if (player.id && paidFpr.has(player.id) && !emittedPaid.has(player.id)
          && !sourceParticipants.some(p => this.buildParticipantKey(p) === this.buildParticipantKey(player))) {
          sourceParticipants.push(player);
        }
      }
    }
    const participants = this.mergeTournamentParticipants(
      sourceParticipants,
      // Do not copy a payment to a replacement booking via the generic phone merge.
      customParticipants.filter(player => !paidFpr.has(player.id ?? '') || !sourceParticipants.some(source =>
        this.buildParticipantKey(player) === this.buildParticipantKey(source)
        && paidFpr.get(player.id ?? '') !== source.vivaBookingId)),
      {
        includeCustomOnly: !sourceProvidesParticipantState
      }
    );
    const paidParticipantsCount = participants.filter((item) => item.paymentStatus === 'PAID').length;
    const participantsCount = Math.max(
      participants.length,
      (sourceParticipantsCount ?? 0) - hiddenCarriers,
      sourceProvidesParticipantState ? 0 : (Number(tournament.participantsCount || 0) || 0) - hiddenCarriers
    );
    const waitlist = Array.isArray(tournament.waitlist) ? tournament.waitlist : [];

    return {
      ...this.withCurrentPricing(tournament),
      exerciseId:
        this.resolveTournamentExerciseId(sourceTournament)
        ?? this.pickString(sourceTournamentSnapshot.exerciseId)
        ?? tournament.exerciseId,
      maxPlayers:
        Number(tournament.maxPlayers || 0) ||
        this.pickNumber(sourceTournamentSnapshot.maxPlayers) ||
        8,
      trainerName:
        this.pickString(sourceTournament?.trainerName)
        ?? this.pickString(sourceTournamentSnapshot.trainerName)
        ?? tournament.trainerName,
      trainerAvatarUrl:
        this.pickNullableString(sourceTournament?.trainerAvatarUrl)
        ?? this.pickNullableString(sourceTournamentSnapshot.trainerAvatarUrl)
        ?? tournament.trainerAvatarUrl
        ?? undefined,
      mechanics: this.buildDefaultTournamentMechanics({
        existing: tournament.mechanics,
        tournamentType:
          tournament.tournamentType ?? this.pickString(sourceTournamentSnapshot.tournamentType),
        maxPlayers:
          Number(tournament.maxPlayers || 0) ||
          this.pickNumber(sourceTournamentSnapshot.maxPlayers) ||
          8
      }),
      participants,
      participantsCount,
      paidParticipantsCount:
        paidParticipantsCount > 0 ? paidParticipantsCount : tournament.paidParticipantsCount,
      waitlist,
      waitlistCount: waitlist.length,
      details: {
        ...(tournament.details && typeof tournament.details === 'object' ? tournament.details : {}),
        sourceTournamentSnapshot: hiddenCarriers ? { ...sourceTournamentSnapshot,
          participants: sourceParticipants, participantsCount: Math.max(0, (sourceParticipantsCount ?? 0) - hiddenCarriers)
        } : sourceTournamentSnapshot
      }
    };
  }

  private ensureTournamentDefaults(tournament: CustomTournament): CustomTournament {
    return {
      ...this.withCurrentPricing(tournament),
      mechanics: this.buildDefaultTournamentMechanics({
        existing: tournament.mechanics,
        tournamentType: tournament.tournamentType,
        maxPlayers: tournament.maxPlayers
      }),
      changeLog: Array.isArray(tournament.changeLog) ? tournament.changeLog : []
    };
  }

  private buildDefaultTournamentMechanics(input: {
    existing?: TournamentMechanics;
    tournamentType?: string;
    maxPlayers?: number;
  }): TournamentMechanics {
    const existing = input.existing;
    const existingConfig = existing?.config;
    const resolvedConfig: AmericanoGeneratorConfig = {
      mode: this.resolveMechanicsMode(input.tournamentType, existingConfig?.mode),
      rounds: typeof existingConfig?.rounds === 'number' ? existingConfig.rounds : null,
      courts: typeof existingConfig?.courts === 'number' ? existingConfig.courts : null,
      useRatings: existingConfig?.useRatings !== false,
      firstRoundSeeding: existingConfig?.firstRoundSeeding ?? 'auto',
      roundExactThreshold:
        typeof existingConfig?.roundExactThreshold === 'number'
          ? existingConfig.roundExactThreshold
          : 12,
      balanceOutlierThreshold:
        typeof existingConfig?.balanceOutlierThreshold === 'number'
          ? existingConfig.balanceOutlierThreshold
          : 1.1,
      balanceOutlierWeight:
        typeof existingConfig?.balanceOutlierWeight === 'number'
          ? existingConfig.balanceOutlierWeight
          : 120,
      strictPartnerUniqueness: existingConfig?.strictPartnerUniqueness ?? 'high',
      strictBalance: existingConfig?.strictBalance ?? 'medium',
      avoidRepeatOpponents: existingConfig?.avoidRepeatOpponents !== false,
      avoidRepeatPartners: existingConfig?.avoidRepeatPartners !== false,
      distributeByesEvenly: existingConfig?.distributeByesEvenly !== false,
      historyDepth:
        typeof existingConfig?.historyDepth === 'number' ? existingConfig.historyDepth : 0,
      localSearchIterations:
        typeof existingConfig?.localSearchIterations === 'number'
          ? existingConfig.localSearchIterations
          : 6,
      pairingExactThreshold:
        typeof existingConfig?.pairingExactThreshold === 'number'
          ? existingConfig.pairingExactThreshold
          : 16,
      matchExactThreshold:
        typeof existingConfig?.matchExactThreshold === 'number'
          ? existingConfig.matchExactThreshold
          : 12,
      weights: {
        ...DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS,
        ...(existingConfig?.weights || {})
      }
    };

    return {
      enabled: existing?.enabled !== false,
      config: resolvedConfig,
      history: Array.isArray(existing?.history) ? existing?.history : undefined,
      notes: this.pickString(existing?.notes) ?? undefined,
      raw:
        existing?.raw && typeof existing.raw === 'object'
          ? (existing.raw as Record<string, unknown>)
          : undefined
    };
  }

  private resolveMechanicsMode(
    tournamentType?: string,
    existingMode?: AmericanoGeneratorConfig['mode']
  ): AmericanoGeneratorConfig['mode'] {
    if (
      existingMode === 'full_americano' ||
      existingMode === 'short_americano' ||
      existingMode === 'competitive_americano' ||
      existingMode === 'dynamic_americano' ||
      existingMode === 'team_americano' ||
      existingMode === 'team_mexicano' ||
      existingMode === 'flex_americano' ||
      existingMode === 'round_robin'
    ) {
      return existingMode;
    }

    const normalizedType = String(tournamentType ?? '').trim().toLowerCase();
    if (
      normalizedType === 'team_americano' ||
      (normalizedType.includes('американо') && normalizedType.includes('парн'))
    ) {
      return 'team_americano';
    }
    if (
      normalizedType === 'team_mexicano' ||
      (normalizedType.includes('мексикано') && normalizedType.includes('парн'))
    ) {
      return 'team_mexicano';
    }
    if (normalizedType === 'flex_americano' || normalizedType.includes('flex')) {
      return 'flex_americano';
    }
    if (
      normalizedType === 'round_robin' ||
      normalizedType.includes('round robin') ||
      normalizedType.includes('робин')
    ) {
      return 'round_robin';
    }
    if (normalizedType.includes('compet')) {
      return 'competitive_americano';
    }
    return 'short_americano';
  }

  // A snapshot source identifies the event, not the origin of its player levels.
  // Strip legacy Viva aliases on read, including snapshots embedded in LK tournaments.
  private withoutSnapshotLevels<T extends { participants?: unknown; waitlist?: unknown }>(source: T): T {
    const clean = (rows: unknown[]) => rows.map(row => {
      const participant = this.toRecord(row);
      if (!participant) return row;
      const {
        levelLabel, level, ratingLabel, rating, levelScore, levelNumeric, ratingNumeric, ratingValue,
        level_label, rating_label, level_score, level_numeric, rating_numeric, rating_value, gameRating, game_rating,
        ...identity
      } = participant;
      return identity;
    });
    return {
      ...source,
      ...(Array.isArray(source.participants) ? { participants: clean(source.participants) } : {}),
      ...(Array.isArray(source.waitlist) ? { waitlist: clean(source.waitlist) } : {})
    };
  }

  private getSourceTournamentSnapshot(tournament: CustomTournament): Record<string, unknown> {
    if (!tournament.details || typeof tournament.details !== 'object') {
      return {};
    }

    const snapshot = tournament.details.sourceTournamentSnapshot;
    return snapshot && typeof snapshot === 'object'
      ? this.withoutSnapshotLevels(snapshot as Record<string, unknown>)
      : {};
  }

  private buildPersistedSourceTournamentReadModel(
    tournament: CustomTournament,
    requestedSourceId: string
  ): Tournament {
    const snapshot = this.getSourceTournamentSnapshot(tournament);
    const sourceTournamentId =
      this.pickString(snapshot.id)
      ?? this.pickString(tournament.sourceTournamentId)
      ?? requestedSourceId;
    const snapshotSource = this.pickString(snapshot.source)?.toUpperCase();
    return {
      id: sourceTournamentId,
      exerciseId:
        this.pickString(snapshot.exerciseId)
        ?? this.pickString(tournament.exerciseId)
        ?? sourceTournamentId,
      source: snapshotSource === 'LK_PADELHUB' ? 'LK_PADELHUB' : 'VIVA',
      name: this.pickString(snapshot.name) ?? tournament.name,
      status: tournament.status,
      rawStatus: this.pickString(snapshot.status) ?? tournament.rawStatus ?? tournament.status,
      startsAt: this.pickString(snapshot.startsAt) ?? tournament.startsAt,
      endsAt: this.pickString(snapshot.endsAt) ?? tournament.endsAt,
      studioId: this.pickString(snapshot.studioId) ?? tournament.studioId,
      studioName: this.pickString(snapshot.studioName) ?? tournament.studioName,
      courtName: this.pickString(snapshot.courtName) ?? tournament.courtName,
      locationName: this.pickString(snapshot.locationName) ?? tournament.locationName,
      trainerId: this.pickString(snapshot.trainerId) ?? tournament.trainerId,
      trainerName: this.pickString(snapshot.trainerName) ?? tournament.trainerName,
      trainerAvatarUrl:
        this.pickNullableString(snapshot.trainerAvatarUrl)
        ?? tournament.trainerAvatarUrl
        ?? undefined,
      exerciseTypeId:
        this.pickString(snapshot.exerciseTypeId) ?? tournament.exerciseTypeId,
      tournamentType:
        this.pickString(snapshot.tournamentType) ?? tournament.tournamentType,
      maxPlayers:
        this.pickNumber(snapshot.maxPlayers)
        ?? tournament.maxPlayers,
      participants: this.readSnapshotParticipants(snapshot),
      participantsCount:
        this.pickNumber(snapshot.participantsCount)
        ?? tournament.participantsCount
    };
  }

  private readSnapshotParticipants(snapshot: Record<string, unknown>): TournamentParticipant[] {
    if (!Array.isArray(snapshot.participants)) {
      return [];
    }

    const seen = new Set<string>();
    return snapshot.participants
      .map((entry) => this.toTournamentParticipant(entry))
      .filter((item): item is TournamentParticipant => Boolean(item))
      .filter((participant) => {
        const key = this.buildParticipantKey(participant);
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
  }

  private mergeTournamentParticipants(
    sourceParticipants: TournamentParticipant[],
    customParticipants: TournamentParticipant[],
    options?: {
      includeCustomOnly?: boolean;
    }
  ): TournamentParticipant[] {
    const merged: TournamentParticipant[] = [];
    const indexes = new Map<string, number>();
    const includeCustomOnly = options?.includeCustomOnly !== false;

    sourceParticipants.forEach((participant) => {
      const key = this.buildParticipantKey(participant);
      indexes.set(key, merged.length);
      merged.push({ ...participant });
    });

    customParticipants.forEach((participant) => {
      const key = this.buildParticipantKey(participant);
      const existingIndex = indexes.get(key);
      if (existingIndex === undefined) {
        if (!includeCustomOnly) {
          return;
        }
        indexes.set(key, merged.length);
        merged.push({ ...participant });
        return;
      }

      merged[existingIndex] = this.mergeSourceAndCustomParticipant(
        merged[existingIndex],
        participant
      );
    });

    return merged;
  }

  private mergeSourceAndCustomParticipant(
    sourceParticipant: TournamentParticipant,
    customParticipant: TournamentParticipant
  ): TournamentParticipant {
    return {
      ...customParticipant,
      ...sourceParticipant,
      id: sourceParticipant.id ?? customParticipant.id,
      name: sourceParticipant.name || customParticipant.name,
      phone: sourceParticipant.phone ?? customParticipant.phone,
      avatarUrl: sourceParticipant.avatarUrl ?? customParticipant.avatarUrl,
      levelLabel: customParticipant.levelLabel,
      gender: sourceParticipant.gender ?? customParticipant.gender,
      paymentStatus: sourceParticipant.paymentStatus ?? customParticipant.paymentStatus,
      status: sourceParticipant.status ?? customParticipant.status,
      registeredAt: sourceParticipant.registeredAt ?? customParticipant.registeredAt,
      paidAt: sourceParticipant.paidAt ?? customParticipant.paidAt,
      notes: sourceParticipant.notes ?? customParticipant.notes
    };
  }

  private isLiveVivaParticipantState(
    sourceTournament: Tournament | undefined,
    sourceTournamentSnapshot: Record<string, unknown>
  ): boolean {
    const source = this.pickString(sourceTournament?.source ?? sourceTournamentSnapshot.source)
      ?.toUpperCase();
    if (source !== 'VIVA' || !sourceTournament) {
      return false;
    }

    return (
      Array.isArray(sourceTournament.participants)
      || this.pickNumber(sourceTournament.participantsCount) !== undefined
    );
  }

  private buildParticipantKey(participant: TournamentParticipant): string {
    const phone = this.normalizePhone(participant.phone);
    if (phone) {
      return `phone:${phone}`;
    }
    return `name:${String(participant.name || '').trim().toLowerCase()}`;
  }

  private toTournamentParticipant(value: unknown): TournamentParticipant | null {
    if (!value || typeof value !== 'object') {
      return null;
    }

    const record = value as Record<string, unknown>;
    const name = this.pickString(record.name);
    if (!name) {
      return null;
    }

    const paymentStatus = this.pickString(record.paymentStatus);
    const status = this.pickString(record.status);
    return {
      id: this.pickString(record.id) ?? undefined,
      ...(this.pickString(record.vivaBookingId) ? { vivaBookingId: this.pickString(record.vivaBookingId) } : {}),
      name,
      phone: this.normalizePhone(record.phone) ?? undefined,
      levelLabel: this.pickString(record.levelLabel) ?? undefined,
      avatarUrl: this.pickNullableString(record.avatarUrl ?? record.photo) ?? undefined,
      gender: this.normalizeGender(record.gender),
      paymentStatus:
        paymentStatus === 'PAID' ? 'PAID' : paymentStatus === 'UNPAID' ? 'UNPAID' : undefined,
      status: status === 'WAITLIST' ? 'WAITLIST' : 'REGISTERED',
      waitlistReason: this.normalizeWaitlistReason(record.waitlistReason) ?? undefined,
      registeredAt: this.pickString(record.registeredAt) ?? undefined,
      paidAt: this.pickString(record.paidAt) ?? undefined,
      notes: this.pickString(record.notes) ?? undefined
    };
  }

  private tournamentLevelMode(): TournamentLevelAdmissionMode {
    return readTournamentLevelAdmissionMode(process.env);
  }

  /** Single mandatory owner rule; caller labels are only used by read-only previews. */
  private evaluateAccess(
    tournament: CustomTournament,
    levelLabel?: string
  ): TournamentAccessCheckResponse {
    const mode = this.tournamentLevelMode();
    if (mode === 'LEGACY') return this.evaluateLegacyAccess(tournament, levelLabel);
    const decision = this.decideTournamentLevel(tournament, this.levelEvidenceFromCanonicalLabel(levelLabel));
    const code: TournamentAccessCheckResponse['code'] = decision.allowed
      ? 'OK'
      : decision.reasonCode === 'PLAYER_LEVEL_REQUIRED' || decision.reasonCode === 'PLAYER_LEVEL_UNKNOWN'
        || decision.reasonCode === 'LEVEL_CHECK_UNAVAILABLE' || decision.reasonCode === 'ACTIVITY_LEVEL_INVALID'
        ? decision.reasonCode
        : 'LEVEL_NOT_ALLOWED';
    return {
      ok: decision.allowed,
      code,
      message: decision.message,
      tournamentSlug: tournament.slug,
      accessLevels: tournament.accessLevels,
      ...(decision.playerLevel !== null ? { levelLabel: String(decision.playerLevel) } : {}),
      levelDecision: decision
    };
  }

  private sameAdmissionRule(left: TournamentAdmissionRule, right: { updatedAt?: string; gender?: unknown; accessLevels?: unknown; levelTolerance?: unknown }): boolean {
    return left.updatedAt === right.updatedAt && left.gender === right.gender
      && Array.isArray(left.accessLevels) && Array.isArray(right.accessLevels)
      && JSON.stringify(left.accessLevels) === JSON.stringify(right.accessLevels)
      && (left.levelTolerance ?? 0) === (right.levelTolerance ?? 0);
  }

  private async checkFreshTournamentLevel(tournament: CustomTournament, input: {
    phone?: string; clientId?: string; trustedIdentity?: object; vivaAuthorizationHeader?: string;
  }): Promise<TournamentAccessCheckResponse> {
    let rule: TournamentAdmissionRule | null;
    try { rule = await this.tournamentsPersistence.readPublicAdmissionRule(tournament.id); }
    catch { rule = null; }
    if (!rule || !Array.isArray(rule.accessLevels) || rule.updatedAt !== tournament.updatedAt
      || JSON.stringify(rule.accessLevels) !== JSON.stringify(tournament.accessLevels)
      || (rule.levelTolerance ?? 0) !== (tournament.levelTolerance ?? 0)) {
      return { ok: false, code: 'TOURNAMENT_RULE_CHANGED', message: 'Правила турнира изменились. Повторите запись.',
        tournamentSlug: tournament.slug, accessLevels: tournament.accessLevels };
    }
    let identity = input.trustedIdentity && this.trustedRegistrationIdentities.get(input.trustedIdentity);
    if (!identity && input.vivaAuthorizationHeader) {
      const actor = await this.resolveTournamentActor(input.vivaAuthorizationHeader);
      identity = { clientId: actor.clientId, phone: actor.phoneNorm, tenantKey: actor.tenantKey };
    }
    if (!identity || this.normalizePhone(input.phone) !== this.normalizePhone(identity.phone)
      || (input.clientId !== undefined && input.clientId !== identity.clientId)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    this.assertTournamentActorBinding(tournament, identity);
    // Subscription compatibility needs canonical evidence even for unrestricted tournaments.
    const evidence = await this.resolveTournamentAdmissionLevel(identity);
    return this.levelAccessResponse(tournament, this.decideTournamentLevel(tournament, evidence));
  }

  private levelAccessResponse(tournament: CustomTournament, decision: TournamentLevelDecision): TournamentAccessCheckResponse {
    return { ok: decision.allowed, code: decision.allowed ? 'OK' : decision.reasonCode as TournamentAccessCheckResponse['code'],
      message: decision.message, tournamentSlug: tournament.slug, accessLevels: tournament.accessLevels,
      ...(decision.playerLevel !== null ? { levelLabel: String(decision.playerLevel) } : {}), levelDecision: decision };
  }

  /** Admin additions and manual waitlist promotion are admissions, even on a full-roster PATCH. */
  private async checkRosterAdditions(current: TournamentLevelRuleInput & Pick<CustomTournament, 'participants' | 'waitlist'>, mutation: UpdateCustomTournamentMutation, persistedId?: string): Promise<void> {
    const next = { ...current, ...Object.fromEntries(Object.entries(mutation).filter(([, value]) => value !== undefined)) };
    if (mutation.participants || mutation.maxPlayers !== undefined) {
      const phones = (mutation.participants ?? current.participants).map(p => this.normalizePhone(p.phone));
      if (phones.some(p => !p) || new Set(phones).size !== phones.length) {
        throw new ConflictException({ code: 'TOURNAMENT_ROSTER_IDENTITY_INVALID' });
      }
      const maxPlayers = Number((next as Partial<CustomTournament>).maxPlayers);
      const held = this.getPendingJoinPayments(current as CustomTournament)
        .filter(payment => this.isCapacityHoldingPendingJoinPayment(payment))
        .map(payment => this.normalizePhone(payment.phone));
      if (Number.isFinite(maxPlayers) && new Set([...phones, ...held]).size > maxPlayers) {
        throw new ConflictException({ code: 'TOURNAMENT_FULL' });
      }
    }
    const active = new Set(current.participants.map(p => this.normalizePhone(p.phone)).filter(Boolean));
    const waiting = new Set(current.waitlist.map(p => this.normalizePhone(p.phone)).filter(Boolean));
    const additions = [
      ...(mutation.participants ?? []).filter(p => !active.has(this.normalizePhone(p.phone))),
      ...(mutation.waitlist ?? []).filter(p => !active.has(this.normalizePhone(p.phone)) && !waiting.has(this.normalizePhone(p.phone)))
    ];
    if (additions.length && persistedId && mutation.accessLevels === undefined) {
      let raw: TournamentAdmissionRule | null;
      try { raw = await this.tournamentsPersistence.readPublicAdmissionRule(persistedId); }
      catch { raw = null; }
      if (!raw || !Array.isArray(raw.accessLevels) || raw.updatedAt !== current.updatedAt
        || JSON.stringify(raw.accessLevels) !== JSON.stringify(current.accessLevels)
        || (raw.levelTolerance ?? 0) !== (current.levelTolerance ?? 0)) {
        throw new ConflictException({ code: 'TOURNAMENT_RULE_CHANGED' });
      }
    }
    for (const participant of additions) {
      const phone = this.normalizePhone(participant.phone);
      if (!phone) throw new ConflictException({ code: 'PLAYER_LEVEL_REQUIRED' });
      const decision = this.decideTournamentLevel(next, await this.resolveTournamentAdmissionLevel({ phone }));
      if (!decision.allowed) throw new ConflictException({ code: decision.reasonCode, message: decision.message, levelDecision: decision });
    }
  }

  private levelEvidenceFromCanonicalLabel(levelLabel?: string): PlayerLevelEvidence {
    const raw = this.pickString(levelLabel);
    if (!raw) return { status: 'MISSING' };
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? { status: 'OK', ratingNumeric: numeric } : { status: 'UNKNOWN' };
  }

  private decideTournamentLevel(tournament: TournamentLevelRuleInput, player: PlayerLevelEvidence): TournamentLevelDecision {
    return evaluateTournamentLevelAdmission(tournament, player, { mode: this.tournamentLevelMode() });
  }

  /**
   * Trusted player level for admission: CUP canonical `player_rating_state` only. There is no
   * provider read and no fallback; a missing state, an inconsistent state and an unavailable
   * rating store are reported as different evidence.
   */
  async resolveTournamentAdmissionLevel(identity: { clientId?: string; phone?: string }): Promise<PlayerLevelEvidence> {
    if (!this.playerRatingsService) return { status: 'UNAVAILABLE' };
    const phone = this.normalizePhone(identity.phone);
    if (!identity.clientId && !phone) return { status: 'UNKNOWN' };
    try {
      const canonical = await this.playerRatingsService.resolveCanonicalLevelByIdentity({
        clientId: identity.clientId,
        phone: phone ?? ''
      });
      if (!canonical) return { status: 'MISSING' };
      return Number.isFinite(canonical.ratingNumeric)
        ? { status: 'OK', ratingNumeric: canonical.ratingNumeric }
        : { status: 'UNKNOWN' };
    } catch (error) {
      if (identity.clientId && phone && error instanceof ConflictException
        && this.toRecord(error.getResponse())?.code === 'RATING_IDENTITY_CONFLICT') {
        throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
      }
      return error instanceof ConflictException ? { status: 'UNKNOWN' } : { status: 'UNAVAILABLE' };
    }
  }

  assertTournamentOwnerNewOperationsOpen(): void {
    if (process.env.TOURNAMENT_OWNER_RECOVERY_ONLY === 'true') {
      throw new ServiceUnavailableException({ code: 'TOURNAMENT_NEW_OPERATIONS_PAUSED' });
    }
  }

  async verifyCheckoutOwner(auth?: string, token?: string) {
    if (!this.lkIdentityService) throw new ServiceUnavailableException({ code: 'TOURNAMENT_OWNER_AUTH_UNAVAILABLE' });
    const { actor } = await this.lkIdentityService.verify(auth, token);
    if (!actor.verified || !actor.tenantKey) throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    return this.confirmTournamentActor(actor, auth);
  }

  async resolveCheckoutIdentity(exerciseRef: string, auth?: string, trustedIdentity?: object) {
    const registered = trustedIdentity && this.trustedRegistrationIdentities.get(trustedIdentity)?.actor;
    if (registered) return this.refreshCheckoutIdentity(exerciseRef, registered);
    if (!this.lkIdentityService) throw new ServiceUnavailableException({ code: 'TOURNAMENT_ELIGIBILITY_NOT_CONFIGURED' });
    const { actor } = await this.lkIdentityService.verifyTrustedBearer(auth);
    const target = await this.readCheckoutTarget(exerciseRef, actor.tenantKey);
    return this.bindCheckoutActor(target, await this.confirmTournamentActor(actor, auth));
  }

  async resolveVivaTennisCheckoutActor(auth?: string) {
    const actor = await this.resolveTournamentActor(auth);
    if (actor.tenantKey !== this.vivaEndUserWidgetId) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    return actor;
  }

  async refreshCheckoutIdentity(exerciseRef: string, actor: ConfirmedTournamentActor) {
    return this.bindCheckoutActor(await this.readCheckoutTarget(exerciseRef, actor.tenantKey), actor);
  }

  private bindCheckoutActor(target: Awaited<ReturnType<TournamentsService['readCheckoutTarget']>>, actor: ConfirmedTournamentActor) {
    this.assertTournamentActorBinding(target.tournament, { clientId: actor.clientId, phone: actor.phoneNorm });
    return { ...target, actor };
  }

  isFprNetworkWidget(tenantKey: string): boolean {
    const widgets = [process.env.VIVA_END_USER_WIDGET_ID, ...(process.env.VIVA_END_USER_WIDGET_IDS ?? '').split(',')]
      .map(value => value?.trim()).filter(Boolean);
    return widgets.length ? widgets.includes(tenantKey) : tenantKey === this.vivaEndUserWidgetId;
  }

  async listFprExceptions(user: RequestUser, after: string) {
    if (typeof after !== 'string' || (after && !/^[A-Za-z0-9._:-]{1,200}$/.test(after))) {
      throw new BadRequestException({ code: 'FPR_EXCEPTION_CURSOR_INVALID' });
    }
    const scope = getStationScopeForPermission(user, 'tournaments:read');
    const page = await this.tournamentsPersistence.listFprExceptions(after, scope && this.normalizeFilterValues(scope));
    const items = page.items.flatMap(({ tournament, exception }) => {
      if (!this.isTournamentVisibleForUser(tournament, user, 'tournaments:read')) return [];
      const booking = this.resolveBookingConfig(tournament, true);
      const exerciseId = this.pickString(booking.vivaExerciseId);
      const studioId = this.pickString(booking.vivaStudioId);
      const tenantKey = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
      if (!exerciseId || !studioId || !tenantKey) return [];
      const bindingChanged = exception.eventDigest !== fprEventDigest({ tournamentId: tournament.id, tenantKey, exerciseId, studioId });
      return [{ tournamentId: tournament.id, exerciseId, studioId, bindingChanged, ...exception }];
    });
    return { items, next: page.next };
  }

  async readFprException(exerciseId: string, user: RequestUser, tournamentId?: string) {
    const target = await this.readFprAdminTarget(exerciseId, user, 'tournaments:read', tournamentId);
    return await this.tournamentsPersistence.readFprException({ ...target, tournamentId: target.tournament.id },
      target.mappingChecks, true);
  }

  async writeFprException(exerciseId: string, user: RequestUser, body: Record<string, unknown> | undefined,
    tournamentId?: string) {
    if (!body || typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision)
      || body.expectedRevision < 0 || body.expectedRevision >= Number.MAX_SAFE_INTEGER
      || typeof body.excluded !== 'boolean' || typeof body.reason !== 'string'
      || body.reason.trim().length === 0 || body.reason.trim().length > 500
      || (body.previousEventDigest !== undefined &&
        (typeof body.previousEventDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(body.previousEventDigest)))) {
      throw new BadRequestException({ code: 'FPR_EXCEPTION_INVALID' });
    }
    const target = await this.readFprAdminTarget(exerciseId, user, 'tournaments:write', tournamentId);
    return this.tournamentsPersistence.writeFprException({ ...target, tournamentId: target.tournament.id },
      target.mappingChecks, body.expectedRevision, body.excluded, body.reason.trim(), user.id, body.previousEventDigest);
  }

  private async readFprAdminTarget(exerciseId: string, user: RequestUser, permission: 'tournaments:read' | 'tournaments:write',
    tournamentId?: string) {
    const target = await this.tournamentsPersistence.findCheckoutTournamentByExerciseId(exerciseId);
    if (!target) throw new NotFoundException({ code: 'TOURNAMENT_TARGET_UNMAPPED' });
    this.ensureTournamentVisibleForUser(target.tournament, user, permission);
    const booking = this.resolveBookingConfig(target.tournament, true);
    const tenantKey = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    const context = await this.readCheckoutTarget(exerciseId, tenantKey);
    if (context.tournament.id !== target.tournament.id
      || (tournamentId !== undefined && context.tournament.id !== tournamentId)) {
      throw new ConflictException({ code: 'TOURNAMENT_TARGET_CHANGED' });
    }
    this.ensureTournamentVisibleForUser(context.tournament, user, permission);
    return context;
  }

  async readCheckoutTarget(exerciseRef: string, actorTenantKey: string) {
    this.ensurePersistenceEnabled();
    const target = await this.tournamentsPersistence.findCheckoutTournamentByExerciseId(exerciseRef);
    if (!target) throw new NotFoundException({ code: 'TOURNAMENT_TARGET_UNMAPPED' });
    const { tournament, mappingChecks, fprRegistration } = target;
    const booking = this.resolveBookingConfig(tournament, true);
    const exerciseId = this.pickString(booking.vivaExerciseId), studioId = this.pickString(booking.vivaStudioId);
    const tenantKey = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    if (exerciseId !== exerciseRef || !studioId || !tenantKey) throw new ConflictException({ code: 'TOURNAMENT_TARGET_UNMAPPED' });
    if (tenantKey !== actorTenantKey) throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    return { tournament, exerciseId, studioId, tenantKey, mappingChecks, fprRegistration };
  }

  async checkCheckoutAdmission(
    context: Awaited<ReturnType<TournamentsService['resolveCheckoutIdentity']>>,
    auth?: string,
    channel: 'LK1' | 'PUBLIC_TOURNAMENT' = 'PUBLIC_TOURNAMENT'
  ) {
    const { tournament, actor } = context;
    const input = { phone: actor.phoneNorm, clientId: actor.clientId, vivaAuthorizationHeader: auth,
      trustedIdentity: this.rememberRegistrationIdentity({ phone: actor.phoneNorm, clientId: actor.clientId }) };
    const access = await this.checkFreshTournamentLevel(tournament, input);
    if (!access.ok) throw new ForbiddenException({ code: access.code, message: access.message });
    const gender = await this.checkGenderAdmission(tournament, input, channel !== 'LK1');
    if (!gender.ok) throw new ForbiddenException({ code: gender.code, message: gender.message });
    return gender.decision;
  }

  /** Level decision for the authenticated LK player; the decision clients and gateways consume. */
  async getLevelDecisionByTournamentRef(
    tournamentRef: string,
    authorizationHeader?: string,
    registrationIdentity?: object
  ): Promise<TournamentLevelDecision & { tournamentId: string; exerciseId: string | null; actorClientId: string }> {
    this.ensurePersistenceEnabled();
    const tournament = await this.requireCustomByPublicRef(tournamentRef);
    const registered = registrationIdentity && this.trustedRegistrationIdentities.get(registrationIdentity);
    let identity;
    if (registered?.clientId) {
      identity = { ...registered, clientId: registered.clientId };
    } else {
      const actor = await this.resolveTournamentActor(authorizationHeader);
      identity = { clientId: actor.clientId, phone: actor.phoneNorm, tenantKey: actor.tenantKey };
    }
    const access = await this.checkFreshTournamentLevel(tournament, {
      ...identity, trustedIdentity: this.rememberRegistrationIdentity(identity)
    });
    if (!access.levelDecision) throw new ConflictException({ code: access.code, message: access.message });
    return { ...access.levelDecision, tournamentId: tournament.id,
      exerciseId: this.resolveBookingConfig(tournament).vivaExerciseId ?? null, actorClientId: identity.clientId };
  }

  /**
   * Admission input for the server-owned booking (disabled by default). Verifies the LK bearer,
   * evaluates the CUP level decision and the existing gender check for that actor and reads the
   * organizer-configured price. No provider write happens here.
   */
  async resolveServerBookingAdmission(
    tournamentRef: string,
    authorizationHeader?: string
  ): Promise<TournamentServerBookingAdmission> {
    this.ensurePersistenceEnabled();
    const actor = await this.resolveTournamentActor(authorizationHeader);
    return {
      ...await this.evaluateServerBookingAdmission(tournamentRef, actor),
      refresh: async () => {
        const admission = await this.evaluateServerBookingAdmission(tournamentRef, actor);
        if (admission.exerciseId) {
          const current = await this.readCheckoutTarget(admission.exerciseId, actor.tenantKey);
          if (current.tournament.id !== admission.tournamentId || current.studioId !== admission.studioId) {
            // The coordinator still reports existing attempts by their original CUP ID.
            return { ...admission, otherRefusal: { code: 'TOURNAMENT_RULE_CHANGED', message: 'Карточка турнира изменилась.' } };
          }
        }
        return admission;
      }
    };
  }

  private async evaluateServerBookingAdmission(
    tournamentRef: string,
    actor: ConfirmedTournamentActor
  ): Promise<TournamentServerBookingAdmission> {
    const tournament = await this.requireCustomByPublicRef(tournamentRef);
    const identity = { phone: actor.phoneNorm, clientId: actor.clientId, tenantKey: actor.tenantKey };
    this.assertTournamentActorBinding(tournament, identity);
    const player = await this.resolveTournamentAdmissionLevel(identity);
    const decision = this.decideTournamentLevel(tournament, player);
    const gender = await this.checkGenderAdmission(tournament, {
      ...identity, trustedIdentity: this.rememberRegistrationIdentity(identity)
    });
    const booking = this.resolveBookingConfig(tournament);
    const details = this.toRecord(tournament.details) ?? {};
    const rawBooking = this.toRecord(details.booking) ?? {};
    return {
      tournamentId: tournament.id,
      exerciseId: booking.vivaExerciseId ?? null,
      studioId: booking.vivaStudioId ?? null,
      levelMode: decision.mode,
      decision,
      actor: { clientId: actor.clientId, phone: actor.phoneNorm },
      price: parseTournamentServerBookingPrice(rawBooking.serverBooking),
      otherRefusal: !this.isTournamentRegistrationOpen(tournament)
        ? { code: 'TOURNAMENT_LOCAL_CLOSED', message: 'Запись на турнир закрыта.' }
        : gender.ok ? null : { code: gender.code, message: gender.message }
    };
  }

  /**
   * Read-only organizer report: what the v2 rule decides for everyone already on the roster,
   * including players whose booking reached CUP from Viva (e.g. a direct Viva end-user booking
   * that bypassed PadlHub). Nothing is removed, cancelled or refunded, and nothing is written to
   * Viva; the organizer decides manually. The level comes only from CUP canonical state.
   */
  async getLevelAdmissionReport(id: string, user?: RequestUser): Promise<TournamentLevelAdmissionReport> {
    this.ensurePersistenceEnabled();
    const stored = await this.tournamentsPersistence.findCustomTournamentById(id);
    if (!stored) throw new NotFoundException(`Custom tournament with id ${id} not found`);
    const tournament = await this.hydrateCustomTournament(stored);
    this.ensureTournamentVisibleForUser(tournament, user, 'tournaments:read');
    const rule = describeTournamentLevelRule(tournament, this.tournamentLevelMode());
    const roster = [
      ...tournament.participants.map((participant) => ({ participant, list: 'PARTICIPANT' as const })),
      ...tournament.waitlist.map((participant) => ({ participant, list: 'WAITLIST' as const }))
    ];
    const limit = 200;
    const entries: TournamentLevelAdmissionReport['entries'] = [];
    if (rule.ruleKind !== 'NONE') {
      for (const { participant, list } of roster.slice(0, limit)) {
        const phone = this.normalizePhone(participant.phone);
        const evidence: PlayerLevelEvidence = phone
          ? await this.resolveTournamentAdmissionLevel({ phone })
          : { status: 'UNKNOWN' };
        const decision = evaluateTournamentLevelAdmission(tournament, evidence, { mode: 'ENFORCE' });
        entries.push({
          participantId: participant.id ?? null,
          name: participant.name,
          phoneMasked: phone ? this.maskPhoneForLog(phone) : null,
          list,
          status: participant.status ?? null,
          paymentStatus: participant.paymentStatus ?? null,
          allowed: decision.allowed,
          reasonCode: decision.reasonCode,
          playerLevel: decision.playerLevel
        });
      }
    }
    return {
      tournamentId: tournament.id,
      rule,
      generatedAt: new Date().toISOString(),
      truncated: rule.ruleKind !== 'NONE' && roster.length > limit,
      checked: entries.length,
      outsideRule: entries.filter((entry) => !entry.allowed).length,
      entries
    };
  }

  private evaluateLegacyAccess(
    tournament: CustomTournament,
    levelLabel?: string
  ): TournamentAccessCheckResponse {
    const normalizedLevel = this.normalizeLevel(levelLabel);
    if (tournament.accessLevels.length === 0) {
      return {
        ok: true,
        code: 'OK',
        message: 'Турнир доступен без ограничений по уровню.',
        tournamentSlug: tournament.slug,
        accessLevels: tournament.accessLevels,
        levelLabel: normalizedLevel ?? undefined
      };
    }

    if (!normalizedLevel) {
      return {
        ok: false,
        code: 'PLAYER_LEVEL_REQUIRED',
        message: 'Для записи нужен уровень игрока.',
        tournamentSlug: tournament.slug,
        accessLevels: tournament.accessLevels
      };
    }

    if (!this.isLevelAllowedByList(normalizedLevel, tournament.accessLevels)) {
      return {
        ok: false,
        code: 'LEVEL_NOT_ALLOWED',
        message: 'Уровень игрока не подходит под условия этого турнира.',
        tournamentSlug: tournament.slug,
        accessLevels: tournament.accessLevels,
        levelLabel: normalizedLevel
      };
    }

    return {
      ok: true,
      code: 'OK',
      message: 'Уровень игрока подходит для участия в турнире.',
      tournamentSlug: tournament.slug,
      accessLevels: tournament.accessLevels,
      levelLabel: normalizedLevel
    };
  }

  private resolveJoinPayment(
    tournament: CustomTournament,
    client: TournamentPublicClientProfile,
    levelLabel?: string,
    vivaPurchaseOptions?: TournamentPurchaseOption[]
  ): TournamentJoinPaymentState {
    const booking = this.resolveBookingConfig(tournament);
    const purchaseOptions =
      Array.isArray(vivaPurchaseOptions) && vivaPurchaseOptions.length > 0
        ? vivaPurchaseOptions
        : booking.purchaseOptions;
    const pricedPurchaseOptions = this.applyTournamentEnergyPurchasePricing(
      tournament,
      purchaseOptions
    );
    const requiresPurchase = booking.required || pricedPurchaseOptions.length > 0;
    if (!requiresPurchase) {
      return {
        required: false,
        code: 'NOT_REQUIRED',
        message: 'Дополнительная оплата для участия в турнире не требуется.',
        availableSubscriptions: [],
        purchaseOptions: pricedPurchaseOptions,
        purchaseFlowUrl: booking.purchaseFlowUrl
      };
    }

    const normalizedLevel = this.normalizeLevel(levelLabel) ?? undefined;
    const availableSubscriptions = this.normalizeClientSubscriptions(client.subscriptions).filter(
      (subscription) => this.isSubscriptionCompatible(subscription, booking, tournament, normalizedLevel)
    );

    if (availableSubscriptions.length > 0) {
      return {
        required: true,
        code: 'SUBSCRIPTION_AVAILABLE',
        message: `Можно списать абонемент «${availableSubscriptions[0].label}» для подтверждения участия.`,
        availableSubscriptions,
        selectedSubscription: availableSubscriptions[0],
        purchaseOptions: pricedPurchaseOptions,
        purchaseFlowUrl: booking.purchaseFlowUrl
      };
    }

    return {
      required: true,
      code: 'PURCHASE_REQUIRED',
      message: 'Подходящий абонемент не найден. Сначала нужно купить участие.',
      availableSubscriptions: [],
      purchaseOptions: pricedPurchaseOptions,
      purchaseFlowUrl: booking.purchaseFlowUrl
    };
  }

  private resolveBookingConfig(tournament: CustomTournament, ownerCheckout = false): TournamentBookingConfig {
    const details =
      tournament.details && typeof tournament.details === 'object'
        ? (tournament.details as Record<string, unknown>)
        : {};
    const booking = this.toRecord(details.booking);
    const nestedViva = this.toRecord(booking?.viva);
    const hasBookingMapping = booking && [
      booking.vivaExerciseId, booking.exerciseId, nestedViva?.exerciseId,
      booking.vivaStudioId, booking.studioId, nestedViva?.studioId,
      booking.vivaWidgetId, booking.widgetId, nestedViva?.widgetId
    ].some(value => this.pickString(value) != null);
    const rawBooking = (ownerCheckout && !hasBookingMapping ? null : booking) ?? this.toRecord(details.joinFlow) ?? {};
    const rawViva = this.toRecord(rawBooking.viva) ?? {};
    const acceptedSubscriptions = this.normalizeAcceptedSubscriptions(
      rawBooking.acceptedSubscriptions ?? rawBooking.subscriptions
    );
    const purchaseOptions = this.normalizePurchaseOptions(
      rawBooking.purchaseOptions ?? rawBooking.tariffs
    );
    const enabled =
      rawBooking.enabled === true
      || rawBooking.paymentRequired === true
      || acceptedSubscriptions.length > 0
      || purchaseOptions.length > 0;
    const required =
      rawBooking.paymentRequired === true || (enabled && (acceptedSubscriptions.length > 0 || purchaseOptions.length > 0));

    return {
      enabled,
      required,
      acceptedSubscriptions,
      purchaseOptions,
      purchaseFlowUrl: this.pickString(rawBooking.purchaseFlowUrl ?? rawBooking.purchaseUrl) ?? undefined,
      vivaWidgetId:
        this.pickString(rawBooking.vivaWidgetId ?? rawBooking.widgetId ?? rawViva.widgetId)
        ?? undefined,
      vivaExerciseId:
        this.pickString(rawBooking.vivaExerciseId ?? rawBooking.exerciseId ?? rawViva.exerciseId)
        ?? this.pickString(tournament.exerciseId)
        ?? this.pickString(this.getSourceTournamentSnapshot(tournament).exerciseId)
        ?? this.pickString(tournament.sourceTournamentId)
        ?? this.pickString(this.getSourceTournamentSnapshot(tournament).id)
        ?? undefined,
      vivaStudioId:
        this.pickString(rawBooking.vivaStudioId ?? rawBooking.studioId ?? rawViva.studioId)
        ?? this.pickString(tournament.studioId)
        ?? this.pickString(this.getSourceTournamentSnapshot(tournament).studioId)
        ?? undefined
    };
  }

  private resolveSourceTournamentProvider(
    tournament: CustomTournament
  ): 'VIVA' | 'NON_VIVA' | 'UNKNOWN' {
    const snapshot = this.getSourceTournamentSnapshot(tournament);
    const source = this.pickString(snapshot.source)?.toUpperCase();
    if (source === 'VIVA') {
      return 'VIVA';
    }
    if (source) {
      return 'NON_VIVA';
    }
    return this.pickString(tournament.sourceTournamentId) ? 'UNKNOWN' : 'NON_VIVA';
  }

  private normalizeAcceptedSubscriptions(value: unknown): TournamentAcceptedSubscriptionRule[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const items: TournamentAcceptedSubscriptionRule[] = [];
    value.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        return;
      }
      const record = item as Record<string, unknown>;
      const label = this.pickString(record.label) ?? this.pickString(record.name);
      if (!label) {
        return;
      }
      items.push({
        id:
          this.pickString(record.id)
          ?? this.pickString(record.subscriptionId)
          ?? `accepted-${index + 1}`,
        label,
        description: this.pickString(record.description) ?? undefined,
        writeOffLabel: this.pickString(record.writeOffLabel) ?? undefined,
        compatibleTournamentTypes: this.pickStringArray(
          record.compatibleTournamentTypes ?? record.tournamentTypes
        ),
        compatibleAccessLevels: this.pickStringArray(
          record.compatibleAccessLevels ?? record.accessLevels
        )
      });
    });
    return items;
  }

  private normalizePurchaseOptions(value: unknown): TournamentPurchaseOption[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const items: TournamentPurchaseOption[] = [];
    value.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        return;
      }
      const record = item as Record<string, unknown>;
      const label = this.pickString(record.label) ?? this.pickString(record.title);
      const priceLabel =
        this.pickString(record.priceLabel)
        ?? this.pickString(record.price)
        ?? this.pickString(record.amount);
      if (!label || !priceLabel) {
        return;
      }
      items.push({
        id: this.pickString(record.id) ?? `purchase-${index + 1}`,
        label,
        priceLabel,
        description: this.pickString(record.description) ?? undefined,
        productType: this.normalizeVivaProductType(record.productType ?? record.type)
      });
    });
    return items;
  }

  private normalizeVivaProductCatalog(
    value: unknown,
    productType: 'SUBSCRIPTION' | 'ONE_TIME',
    snapshot = false
  ): TournamentPurchaseOption[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const items: TournamentPurchaseOption[] = [];
    value.forEach((item, index) => {
      const record = this.toRecord(item);
      if (!record) {
        return;
      }
      const id =
        this.pickString(record.id)
        ?? this.pickString(record.productId)
        ?? this.pickString(record.subscriptionId)
        ?? this.pickString(record.oneTimeId)
        ?? `${productType.toLowerCase()}-${index + 1}`;
      const label =
        this.pickString(record.label)
        ?? this.pickString(record.name)
        ?? this.pickString(record.title)
        ?? id;
      const priceLabel =
        this.pickString(record.priceLabel)
        ?? this.pickString(record.price)
        ?? this.pickString(record.amountLabel)
        ?? this.pickString(record.amount)
        ?? this.pickString(record.costLabel)
        ?? this.pickString(record.cost)
        ?? (snapshot && typeof record.cost === 'number' && Number.isSafeInteger(record.cost) && record.cost > 0
          ? `${(record.cost / 100).toLocaleString('ru-RU').replace(/\u00a0/g, ' ')} ₽`
          : '—');
      items.push({
        id,
        label,
        priceLabel,
        description: this.pickString(record.description) ?? undefined,
        productType
      });
    });
    return items;
  }

  private applyTournamentEnergyPurchasePricing(
    tournament: CustomTournament,
    purchaseOptions: TournamentPurchaseOption[]
  ): TournamentPurchaseOption[] {
    const skinAmount = this.parseMoneyAmount(tournament.skin?.priceLabel);
    if (!skinAmount) {
      return purchaseOptions;
    }

    const baseAmount = this.readPositiveNumberEnv(
      'TOURNAMENT_ENERGY_BASE_AMOUNT',
      TOURNAMENT_ENERGY_BASE_AMOUNT
    );
    if (skinAmount === baseAmount) {
      return purchaseOptions;
    }

    const discountAmount = Math.max(0, Math.round(baseAmount - skinAmount));
    if (discountAmount <= 0) {
      return purchaseOptions;
    }

    const priceLabel = this.formatMoneyAmount(skinAmount);
    return purchaseOptions.map((option) => {
      if (!this.isTournamentEnergyPurchaseOption(option)) {
        return option;
      }
      return {
        ...option,
        priceLabel,
        discountAmount,
        baseAmount
      };
    });
  }

  private isTournamentEnergyPurchaseOption(option: TournamentPurchaseOption): boolean {
    if (option.productType !== 'SUBSCRIPTION') {
      return false;
    }

    const configuredIds = this.parseCsvList(process.env.TOURNAMENT_ENERGY_SUBSCRIPTION_IDS);
    if (configuredIds.length > 0) {
      return configuredIds.includes(option.id);
    }

    const normalizedLabel = option.label.trim().toLowerCase();
    return (
      /энерг/.test(normalizedLabel) && /турнир/.test(normalizedLabel)
    ) || (
      /energy/.test(normalizedLabel) && /tournament/.test(normalizedLabel)
    );
  }

  private resolveSelectedPurchaseOption(
    purchaseOptions: TournamentPurchaseOption[],
    selectedPurchaseOptionId?: string
  ): TournamentPurchaseOption | null {
    if (purchaseOptions.length === 0) {
      return null;
    }
    const selectedId = this.pickString(selectedPurchaseOptionId);
    if (selectedId) {
      return purchaseOptions.find((item) => item.id === selectedId) ?? null;
    }
    return purchaseOptions[0];
  }

  private normalizeVivaProductType(value: unknown): 'SUBSCRIPTION' | 'ONE_TIME' | 'SERVICE' | undefined {
    const normalized = this.pickString(value)?.toUpperCase().replace(/[-\s]+/g, '_');
    if (normalized === 'SUBSCRIPTION' || normalized === 'ONE_TIME' || normalized === 'SERVICE') {
      return normalized;
    }
    return undefined;
  }

  private resolveVivaTransactionProductType(
    value: 'SUBSCRIPTION' | 'ONE_TIME' | 'SERVICE' | undefined
  ): 'SUBSCRIPTION' | 'SERVICE' {
    if (value === 'SUBSCRIPTION') {
      return 'SUBSCRIPTION';
    }
    return 'SERVICE';
  }

  private async continuePublicJoinTransactionCreation(input: {
    tournament: CustomTournament;
    pending: PendingJoinPayment;
    purchaseOption: TournamentPurchaseOption;
    payment: TournamentJoinPaymentState;
    input: JoinPurchaseTransactionInput;
  }): Promise<TournamentRegistrationResponse> {
    const recoverDispatched = (current: CustomTournament): TournamentRegistrationResponse | null => {
      const pending = this.findPendingJoinPayment(current, input.pending.phone);
      if (!pending || pending.transactionId !== input.pending.transactionId
        || (pending.state === 'PROVIDER_CREATE_PENDING' && !pending.providerCreateAttemptedAt)) return null;
      if (!pending.providerTransactionId || pending.state === 'PROVIDER_RESULT_UNKNOWN') {
        return this.buildProviderTransactionRecoveryRequired(current, input.payment);
      }
      return { ok: true, code: 'PURCHASE_STARTED', message: 'Продолжите исходную оплату.',
        tournamentId: current.id, tournamentSlug: current.slug,
        payment: { ...input.payment, checkoutUrl: pending.checkoutUrl,
          transactionId: pending.providerTransactionId ?? pending.transactionId } };
    };
    const current = await this.requireCustomBySlug(input.tournament.slug);
    const recovered = recoverDispatched(current);
    if (recovered) return recovered;
    const access = await this.checkFreshTournamentLevel(current, input.input);
    if (!access.ok) return recoverDispatched(await this.requireCustomBySlug(input.tournament.slug))
      ?? { ok: false, code: access.code, message: access.message,
        tournamentId: current.id, tournamentSlug: current.slug, levelDecision: access.levelDecision };
    const gender = await this.checkGenderAdmission(current, input.input);
    if (!gender.ok) return recoverDispatched(await this.requireCustomBySlug(input.tournament.slug))
      ?? this.genderRefusal(current, gender);
    const attemptedAt = new Date().toISOString();
    const claimed = await this.tournamentsPersistence.claimPublicJoinTransactionCreate(
      input.tournament.id,
      input.pending.transactionId,
      input.pending.phone,
      attemptedAt,
      gender.decision
    );
    if (!claimed) {
      const current = await this.requireCustomBySlug(input.tournament.slug);
      const currentPending = this.findPendingJoinPayment(current, input.pending.phone);
      if (currentPending && this.isPendingJoinPaymentReusable(
        currentPending,
        current,
        input.pending.phone
      )) {
        return {
          ok: true,
          code: 'PURCHASE_STARTED',
          message: 'Оплата уже создана. Завершите её, чтобы подтвердить участие.',
          tournamentId: current.id,
          tournamentSlug: current.slug,
          payment: {
            ...input.payment,
            checkoutUrl: currentPending.checkoutUrl,
            transactionId:
              currentPending.providerTransactionId ?? currentPending.transactionId
          }
        };
      }
      return this.buildProviderTransactionRecoveryRequired(current, input.payment);
    }

    const booking = this.resolveBookingConfig(claimed);
    if (booking.vivaExerciseId !== input.pending.exerciseId || booking.vivaStudioId !== input.pending.studioId
      || (booking.vivaWidgetId ?? this.vivaEndUserWidgetId) !== input.pending.widgetId) {
      return this.buildProviderTransactionRecoveryRequired(claimed, input.payment);
    }
    const creation = await this.createVivaJoinTransaction({
      booking,
      purchaseOption: input.purchaseOption,
      tournament: claimed,
      phone: input.pending.phone,
      successUrl: input.input.successUrl,
      failUrl: input.input.failUrl,
      authorizationHeader: input.input.vivaAuthorizationHeader
    });
    if (creation.outcome === 'UNKNOWN') {
      this.logTournamentPaymentProviderResultUnknown(
        claimed.id,
        input.pending.transactionId,
        creation.reasonCode
      );
      return this.buildProviderTransactionRecoveryRequired(claimed, input.payment);
    }

    const transaction = creation.transaction;
    if (transaction.transactionId) {
      const identityRecorded = await this.tournamentsPersistence
        .recordPublicJoinTransactionProviderIdentity(
          claimed.id,
          input.pending.transactionId,
          input.pending.phone,
          transaction.transactionId
        );
      if (!identityRecorded) {
        this.logTournamentPaymentProviderResultUnknown(
          claimed.id,
          input.pending.transactionId,
          'LOCAL_PROVIDER_IDENTITY_BIND_FAILED'
        );
        return this.buildProviderTransactionRecoveryRequired(claimed, input.payment);
      }
    }
    if (
      !transaction.transactionId
      || !transaction.checkoutUrl
      || transaction.amountMinor === undefined
      || !Number.isSafeInteger(transaction.amountMinor)
      || transaction.amountMinor < 0
      || !this.isFutureIsoDateTime(transaction.paymentExpiresAt)
    ) {
      this.logTournamentPaymentProviderResultUnknown(
        claimed.id,
        input.pending.transactionId,
        'INCOMPLETE_SUCCESS_RESPONSE'
      );
      return this.buildProviderTransactionRecoveryRequired(claimed, input.payment);
    }

    const bound = await this.tournamentsPersistence.bindPublicJoinTransaction(
      claimed.id,
      input.pending.transactionId,
      input.pending.phone,
      transaction.transactionId,
      {
        checkoutUrl: transaction.checkoutUrl,
        amountMinor: transaction.amountMinor,
        paymentExpiresAt: transaction.paymentExpiresAt as string
      }
    );
    if (!bound) {
      this.logTournamentPaymentProviderResultUnknown(
        claimed.id,
        input.pending.transactionId,
        'LOCAL_BIND_FAILED'
      );
      return this.buildProviderTransactionRecoveryRequired(claimed, input.payment);
    }
    this.invalidatePublicDirectoryCache();

    return {
      ok: true,
      code: 'PURCHASE_STARTED',
      message: 'Покупка участия создана. Перейдите к оплате, чтобы завершить запись.',
      tournamentId: bound.id,
      tournamentSlug: bound.slug,
      payment: {
        ...input.payment,
        checkoutUrl: transaction.checkoutUrl,
        transactionId: transaction.transactionId
      }
    };
  }

  private buildProviderTransactionRecoveryRequired(
    tournament: CustomTournament,
    payment: TournamentJoinPaymentState
  ): TournamentRegistrationResponse {
    return {
      ok: false,
      code: 'BOOKING_FAILED',
      message: 'Результат создания оплаты Viva не подтверждён. Новая транзакция не будет создана до reconciliation.',
      tournamentId: tournament.id,
      tournamentSlug: tournament.slug,
      payment
    };
  }

  private logTournamentPaymentProviderResultUnknown(
    tournamentId: string,
    attemptId: string,
    reasonCode: string
  ): void {
    this.logger.warn(JSON.stringify({
      event: 'tournament_join_payment_provider_result_unknown',
      tournamentId,
      attemptId,
      reasonCode
    }));
  }

  private async createVivaJoinTransaction(input: {
    booking: TournamentBookingConfig;
    purchaseOption: TournamentPurchaseOption;
    tournament: CustomTournament;
    phone: string;
    successUrl: string;
    failUrl: string;
    authorizationHeader?: string;
  }): Promise<VivaJoinTransactionCreationResult> {
    const widgetId = this.pickString(input.booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    const exerciseId = this.pickString(input.booking.vivaExerciseId);
    const studioId = this.pickString(input.booking.vivaStudioId);
    if (!widgetId || !exerciseId || !studioId) {
      throw new BadRequestException(
        'Для покупки через Viva нужны widgetId, exerciseId и studioId в details.booking'
      );
    }

    const productType = this.resolveVivaTransactionProductType(
      input.purchaseOption.productType
    );
    const productName = productType === 'SERVICE'
      ? this.pickString(input.purchaseOption.label)
      : undefined;
    const url = new URL(
      `/end-user/api/v1/${encodeURIComponent(widgetId)}/transactions`,
      `${this.vivaEndUserApiBaseUrl}/`
    );
    const payload = {
      products: [
        {
          id: input.purchaseOption.id,
          ...(productName ? { name: productName } : {}),
          type: productType,
          count: 1,
          ...(input.purchaseOption.discountAmount
            ? { discountAmount: input.purchaseOption.discountAmount }
            : {}),
          bookingRequests: [
            {
              exerciseId,
              client: null,
              comment: null,
              marketingAttribution: {}
            }
          ]
        }
      ],
      clientPhone: input.phone,
      paymentMethod: 'WIDGET',
      successUrl: input.successUrl,
      failUrl: input.failUrl,
      exerciseId,
      studioId,
      promoCode: null
    };

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(input.authorizationHeader ? { Authorization: input.authorizationHeader } : {}),
          Origin: 'https://padlhub.ru',
          Referer: 'https://padlhub.ru/'
        },
        body: JSON.stringify(payload),
        signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
      });
    } catch {
      return { outcome: 'UNKNOWN', reasonCode: 'TRANSPORT_ERROR' };
    }

    const responsePayload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      return {
        outcome: 'UNKNOWN',
        reasonCode:
          response.status >= 400 && response.status < 500
            ? 'PROVIDER_4XX_UNKNOWN'
            : 'PROVIDER_5XX'
      };
    }

    const checkoutUrl =
      this.findVivaCheckoutUrl(responsePayload)
      ?? this.findVivaCheckoutUrlInHeaders(response.headers);
    const transactionId = this.findVivaTransactionId(responsePayload);
    const responseRecord = this.toRecord(responsePayload) ?? {};
    const responseData = this.toRecord(responseRecord.data) ?? {};
    const amountMinor = this.pickNumber(
      responseRecord.toPay
      ?? responseRecord.toPayMinor
      ?? responseData.toPay
      ?? responseData.toPayMinor
    );
    const paymentExpiresAt = this.pickString(
      responseRecord.paymentDueDate
      ?? responseRecord.paymentExpiresAt
      ?? responseData.paymentDueDate
      ?? responseData.paymentExpiresAt
    );

    return {
      outcome: 'CREATED',
      transaction: {
        transactionId,
        checkoutUrl,
        ...(amountMinor !== undefined && amountMinor >= 0 ? { amountMinor } : {}),
        ...(paymentExpiresAt ? { paymentExpiresAt } : {})
      }
    };
  }

  private async createVivaJoinBookingWithSubscription(input: {
    booking: TournamentBookingConfig;
    phone: string;
    clientSubscriptionId: string;
    authorizationHeader?: string;
  }): Promise<VivaJoinBookingResponse> {
    const widgetId = this.pickString(input.booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    const exerciseId = this.pickString(input.booking.vivaExerciseId);
    if (!widgetId || !exerciseId) {
      throw new BadRequestException(
        'Для записи через Viva нужны widgetId и exerciseId в details.booking'
      );
    }

    const url = new URL(
      `/end-user/api/v2/${encodeURIComponent(widgetId)}/bookings`,
      `${this.vivaEndUserApiBaseUrl}/`
    );
    const payload = {
      exerciseId,
      paymentType: 'SUBSCRIPTION',
      clientSubscriptionId: input.clientSubscriptionId,
      comment: null,
      marketingAttribution: {}
    };
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(input.authorizationHeader ? { Authorization: input.authorizationHeader } : {}),
        Origin: 'https://padlhub.ru',
        Referer: 'https://padlhub.ru/'
      },
      body: JSON.stringify(payload),
      signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
    });

    const responsePayload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const responseRecord = this.toRecord(responsePayload);
      const responseDetails = this.pickString(
        responseRecord
          ? (
            responseRecord.message
            ?? responseRecord.error
            ?? responseRecord.description
            ?? responseRecord.detail
          )
          : undefined
      );
      throw new BadRequestException(
        responseDetails
          ? `Viva booking failed with status ${response.status}: ${responseDetails}`
          : `Viva booking failed with status ${response.status}`
      );
    }

    const record = this.toRecord(responsePayload) ?? {};
    const bookingId = this.pickString(record.bookingId) ?? this.pickString(record.id);
    return { bookingId };
  }

  private findVivaCheckoutUrl(payload: unknown): string | undefined {
    const record = this.toRecord(payload) ?? {};
    const data = this.toRecord(record.data) ?? {};
    const value = this.pickString(record.paymentUrl)
      ?? this.pickString(record.payment_url)
      ?? this.pickString(data.paymentUrl)
      ?? this.pickString(data.payment_url);
    return value && this.isHttpUrl(value) ? value : undefined;
  }

  private findVivaCheckoutUrlInHeaders(headers?: Headers): string | undefined {
    if (!headers) {
      return undefined;
    }
    for (const key of ['location', 'x-payment-url', 'x-checkout-url', 'x-redirect-url']) {
      const value = this.pickString(headers.get(key));
      if (value && this.isHttpUrl(value) && !/api\.vivacrm\.ru/i.test(value)) {
        return value;
      }
    }
    return undefined;
  }

  private findVivaTransactionId(payload: unknown): string | undefined {
    const record = this.toRecord(payload) ?? {};
    const data = this.toRecord(record.data) ?? {};
    return this.pickString(record.transactionId)
      ?? this.pickString(record.transaction_id)
      ?? this.pickString(data.transactionId)
      ?? this.pickString(data.transaction_id);
  }

  private isHttpUrl(value: string): boolean {
    return /^https?:\/\//i.test(value);
  }

  private isFutureIsoDateTime(value: unknown): boolean {
    const normalized = this.pickIsoString(value);
    return Boolean(normalized && Date.parse(normalized) > Date.now());
  }

  private async verifyVivaTransaction(input: {
    booking: TournamentBookingConfig;
    transactionId: string;
    authorizationHeader?: string;
  }): Promise<VivaTransactionVerification> {
    const widgetId = this.pickString(input.booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    if (!widgetId) {
      return { status: 'UNKNOWN' };
    }

    try {
      const url = new URL(
        `/end-user/api/v1/${encodeURIComponent(widgetId)}/transactions/${encodeURIComponent(input.transactionId)}/status`,
        `${this.vivaEndUserApiBaseUrl}/`
      );
      const response = await fetch(url.toString(), {
        headers: {
          Accept: 'application/json',
          ...(input.authorizationHeader ? { Authorization: input.authorizationHeader } : {})
        },
        signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
      });
      if (!response.ok) {
        return { status: 'UNKNOWN' };
      }
      const payload = (await response.json().catch(() => null)) as unknown;
      const record = this.toRecord(payload);
      const responseTransactionId = this.pickString(record?.transactionId);
      const transactionStatus = this.pickString(record?.transactionStatus)?.toUpperCase();
      if (responseTransactionId !== input.transactionId) {
        return { status: 'UNKNOWN' };
      }
      if (transactionStatus === 'PAID') {
        return {
          status: 'PAID',
          evidence: {
            operationId: input.transactionId,
            status: 'PAID',
            verifiedAt: new Date().toISOString()
          }
        };
      }
      return { status: transactionStatus === 'UNPAID' ? 'UNPAID' : 'UNKNOWN' };
    } catch {
      return { status: 'UNKNOWN' };
    }
  }

  private findPendingJoinPayment(
    tournament: CustomTournament,
    phone: string
  ): PendingJoinPayment | null {
    const details = this.toRecord(tournament.details) ?? {};
    const booking = this.toRecord(details.booking) ?? {};
    const pending = Array.isArray(booking.pendingJoinPayments) ? booking.pendingJoinPayments : [];
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return null;
    }
    for (const item of pending) {
      const record = this.toRecord(item);
      const parsed = this.parsePendingJoinPayment(record);
      if (
        !parsed
        || parsed.phone !== normalizedPhone
        || parsed.state === 'EXPIRED'
        || parsed.state === 'FAILED'
      ) {
        continue;
      }
      return parsed;
    }
    return null;
  }

  private parsePendingJoinPayment(
    record: Record<string, unknown> | null
  ): PendingJoinPayment | null {
    if (!record || ['OWNER_COMPLETED', 'OWNER_CANCELLED'].includes(String(record.state))) {
      return null;
    }
    const transactionId = this.pickString(record.transactionId);
    const phone = this.normalizePhone(record.phone);
    if (!transactionId || !phone) {
      return null;
    }
    // Public profile enrichment normalizes the holds before the display projection reads them again.
    const ownerCommand = this.toRecord(record.ownerCommand);
    const ownerSubscription = ownerCommand?.kind === 'SUBSCRIPTION' || record.ownerSubscription === true;
    const residency7291 = ownerCommand?.kind === 'SUBSCRIPTION' ? ownerCommand.residency7291 === true
      : ownerSubscription && record.residency7291 === true;
    const receipt = this.toRecord(record.ownerReceipt);
    const copayBookingId = ownerSubscription
      ? this.pickString(receipt?.kind === 'COPAY' ? receipt.bookingId : record.copayBookingId)
      : undefined;
    const rawSnapshot = this.toRecord(record.eligibilitySnapshot);
    const snapshotResult = this.pickString(rawSnapshot?.result);
    const snapshotActivityType = this.pickString(rawSnapshot?.activityType);
    const snapshotReasonCode = this.pickString(rawSnapshot?.reasonCode);
    const rawGender = this.toRecord(rawSnapshot?.genderDecision);
    const genderDecision: TournamentGenderDecision | undefined = rawGender
      && ['MALE', 'FEMALE', 'MIXED'].includes(String(rawGender.gender))
      && (rawGender.gender === 'MIXED' ? rawGender.playerGender === null : rawGender.playerGender === rawGender.gender)
      && typeof rawGender.updatedAt === 'string' && Number.isFinite(Date.parse(rawGender.updatedAt))
      && typeof rawGender.evaluatedAt === 'string' && Number.isFinite(Date.parse(rawGender.evaluatedAt))
      ? { gender: rawGender.gender as TournamentGender, playerGender: rawGender.playerGender as 'MALE' | 'FEMALE' | null,
        updatedAt: rawGender.updatedAt, evaluatedAt: rawGender.evaluatedAt } : undefined;
    const eligibilitySnapshot = rawSnapshot
      && this.pickString(rawSnapshot.decisionId)
      && this.pickString(rawSnapshot.playerId)
      && this.pickString(rawSnapshot.activityId)
      && snapshotActivityType === 'TOURNAMENT'
      && (snapshotResult === 'ALLOWED' || snapshotResult === 'WARNING')
      && (snapshotReasonCode === 'LEVEL_ALLOWED' || snapshotReasonCode === 'LEVEL_NOT_RESTRICTED')
      ? {
          ...(genderDecision ? { genderDecision } : {}),
          decisionId: this.pickString(rawSnapshot.decisionId) as string,
          playerId: this.pickString(rawSnapshot.playerId) as string,
          activityId: this.pickString(rawSnapshot.activityId) as string,
          activityType: 'TOURNAMENT' as const,
          ...(this.pickNumber(rawSnapshot.playerLevelRank) !== undefined
            ? { playerLevelRank: this.pickNumber(rawSnapshot.playerLevelRank) }
            : {}),
          ...(this.pickNumber(rawSnapshot.activityMinRank) !== undefined
            ? { activityMinRank: this.pickNumber(rawSnapshot.activityMinRank) }
            : {}),
          ...(this.pickNumber(rawSnapshot.activityMaxRank) !== undefined
            ? { activityMaxRank: this.pickNumber(rawSnapshot.activityMaxRank) }
            : {}),
          ...(this.pickNumber(rawSnapshot.effectiveMinRank) !== undefined
            ? { effectiveMinRank: this.pickNumber(rawSnapshot.effectiveMinRank) }
            : {}),
          ...(this.pickNumber(rawSnapshot.effectiveMaxRank) !== undefined
            ? { effectiveMaxRank: this.pickNumber(rawSnapshot.effectiveMaxRank) }
            : {}),
          policyVersion: this.pickNumber(rawSnapshot.policyVersion) ?? 0,
          levelScaleVersion: this.pickNumber(rawSnapshot.levelScaleVersion) ?? 0,
          result: snapshotResult as 'ALLOWED' | 'WARNING',
          reasonCode: snapshotReasonCode as 'LEVEL_ALLOWED' | 'LEVEL_NOT_RESTRICTED',
          evaluatedAt: this.pickString(rawSnapshot.evaluatedAt) ?? ''
        }
      : undefined;
    const state = this.pickString(record.state);
    const operationType = this.pickString(record.operationType);
    const productType = this.pickString(record.productType);
    const currency = this.pickString(record.currency);
    const rawVerifiedPayment = this.toRecord(record.verifiedPayment);
    const verifiedPayment = rawVerifiedPayment
      && this.pickString(rawVerifiedPayment.provider) === 'VIVA'
      && ['TRANSACTION', 'SUBSCRIPTION_BOOKING'].includes(
        this.pickString(rawVerifiedPayment.operationType) ?? ''
      )
      && this.pickString(rawVerifiedPayment.operationId)
      && ['PAID', 'ACTIVE'].includes(this.pickString(rawVerifiedPayment.status) ?? '')
      && this.pickString(rawVerifiedPayment.exerciseId)
      && this.normalizePhone(rawVerifiedPayment.phone)
      && Number.isSafeInteger(this.pickNumber(rawVerifiedPayment.amountMinor))
      && this.pickString(rawVerifiedPayment.currency) === 'RUB'
      && this.pickIsoString(rawVerifiedPayment.verifiedAt)
      ? {
          provider: 'VIVA' as const,
          operationType: this.pickString(rawVerifiedPayment.operationType) as
            'TRANSACTION' | 'SUBSCRIPTION_BOOKING',
          operationId: this.pickString(rawVerifiedPayment.operationId) as string,
          ...(this.pickString(rawVerifiedPayment.bookingId)
            ? { bookingId: this.pickString(rawVerifiedPayment.bookingId) as string }
            : {}),
          ...(this.pickString(rawVerifiedPayment.clientId)
            ? { clientId: this.pickString(rawVerifiedPayment.clientId) as string }
            : {}),
          ...(this.pickString(rawVerifiedPayment.clientSubscriptionId)
            ? {
                clientSubscriptionId: this.pickString(
                  rawVerifiedPayment.clientSubscriptionId
                ) as string
              }
            : {}),
          status: this.pickString(rawVerifiedPayment.status) as 'PAID' | 'ACTIVE',
          exerciseId: this.pickString(rawVerifiedPayment.exerciseId) as string,
          phone: this.normalizePhone(rawVerifiedPayment.phone) as string,
          amountMinor: this.pickNumber(rawVerifiedPayment.amountMinor) as number,
          currency: 'RUB' as const,
          verifiedAt: this.pickIsoString(rawVerifiedPayment.verifiedAt) as string
        }
      : undefined;
    return {
      ...(this.toRecord(record.purchaseOptionSnapshot) ? { purchaseOptionSnapshot: record.purchaseOptionSnapshot as TournamentPurchaseOption } : {}),
      transactionId,
      ...(ownerSubscription ? { ownerSubscription: true, copayBookingId } : {}),
      ...(residency7291 ? { residency7291: true as const } : {}),
      ...(state === 'PROVIDER_CREATE_PENDING'
        || state === 'PROVIDER_RESULT_UNKNOWN'
        || state === 'PENDING_PAYMENT'
        || state === 'BOOKING_CREATION_IN_PROGRESS'
        || state === 'PAID_PENDING_FINALIZATION'
        || state === 'EXPIRED'
        || state === 'FAILED'
        ? { state }
        : {}),
      ...(operationType === 'TRANSACTION' || operationType === 'SUBSCRIPTION_BOOKING'
        ? { operationType }
        : {}),
      clientId: this.pickString(record.clientId) ?? undefined,
      providerTransactionId:
        this.pickString(record.providerTransactionId)
        ?? (operationType === 'TRANSACTION'
          && (state === undefined
            || state === 'PENDING_PAYMENT'
            || state === 'PAID_PENDING_FINALIZATION'
            || state === 'EXPIRED')
          ? transactionId
          : undefined),
      providerBookingId: this.pickString(record.providerBookingId) ?? undefined,
      bookingClaimId: this.pickString(record.bookingClaimId) ?? undefined,
      bookingClaimExpiresAt: this.pickIsoString(record.bookingClaimExpiresAt),
      providerCreateAttemptedAt: this.pickIsoString(record.providerCreateAttemptedAt),
      failedAt: this.pickIsoString(record.failedAt),
      failureCode: this.pickString(record.failureCode) ?? undefined,
      phone,
      name: this.pickString(record.name) ?? undefined,
      avatarUrl: this.pickNullableString(record.avatarUrl ?? record.photo),
      levelLabel: this.normalizeLevel(this.pickString(record.levelLabel)) ?? undefined,
      notes: this.pickString(record.notes) ?? undefined,
      selectedPurchaseOptionId: this.pickString(record.selectedPurchaseOptionId) ?? undefined,
      ...(productType === 'SERVICE' || productType === 'SUBSCRIPTION'
        ? { productType }
        : {}),
      exerciseId: this.pickString(record.exerciseId) ?? undefined,
      studioId: this.pickString(record.studioId) ?? undefined,
      widgetId: this.pickString(record.widgetId) ?? undefined,
      ...(this.pickNumber(record.amountMinor) !== undefined
        ? { amountMinor: this.pickNumber(record.amountMinor) }
        : {}),
      ...(currency === 'RUB' ? { currency: 'RUB' as const } : {}),
      checkoutUrl: this.pickString(record.checkoutUrl) ?? undefined,
      paymentExpiresAt: this.pickString(record.paymentExpiresAt) ?? undefined,
      ...(eligibilitySnapshot ? { eligibilitySnapshot } : {}),
      ...(verifiedPayment ? { verifiedPayment } : {}),
      expiredAt: this.pickIsoString(record.expiredAt),
      createdAt: this.pickString(record.createdAt) ?? new Date().toISOString()
    };
  }

  private buildTournamentEligibilitySnapshot(
    tournament: CustomTournament,
    playerId: string,
    levelLabel?: string,
    genderDecision?: TournamentGenderDecision
  ): NonNullable<PendingJoinPayment['eligibilitySnapshot']> {
    const evaluatedAt = new Date().toISOString();
    const playerLevel = this.parseLevelDescriptor(levelLabel);
    const activityLevels = tournament.accessLevels
      .map((value) => this.parseLevelDescriptor(value))
      .filter((value): value is TournamentLevelDescriptor => Boolean(value));
    const activityMinRank = activityLevels.length > 0
      ? Math.min(...activityLevels.map((value) => value.minScore))
      : undefined;
    const activityMaxRank = activityLevels.length > 0
      ? Math.max(...activityLevels.map((value) => value.maxScore))
      : undefined;
    return {
      ...(genderDecision ? { genderDecision } : {}),
      decisionId: randomUUID(),
      playerId,
      activityId: tournament.id,
      activityType: 'TOURNAMENT',
      ...(playerLevel ? { playerLevelRank: playerLevel.minScore } : {}),
      ...(activityMinRank !== undefined ? { activityMinRank } : {}),
      ...(activityMaxRank !== undefined ? { activityMaxRank } : {}),
      ...(activityMinRank !== undefined ? { effectiveMinRank: activityMinRank } : {}),
      ...(activityMaxRank !== undefined ? { effectiveMaxRank: activityMaxRank } : {}),
      policyVersion: 0,
      levelScaleVersion: 1,
      result: 'ALLOWED',
      reasonCode: activityLevels.length > 0 ? 'LEVEL_ALLOWED' : 'LEVEL_NOT_RESTRICTED',
      evaluatedAt
    };
  }

  private isPendingJoinPaymentBoundToTournament(
    pending: PendingJoinPayment,
    tournament: CustomTournament,
    normalizedPhone: string
  ): boolean {
    const booking = this.resolveBookingConfig(tournament);
    const snapshot = pending.eligibilitySnapshot;
    return (
      (pending.state === 'PENDING_PAYMENT'
        || pending.state === 'BOOKING_CREATION_IN_PROGRESS'
        || pending.state === 'PAID_PENDING_FINALIZATION')
      && pending.phone === normalizedPhone
      && (pending.operationType === 'TRANSACTION'
        || pending.operationType === 'SUBSCRIPTION_BOOKING')
      && (pending.operationType !== 'TRANSACTION' || Boolean(pending.providerTransactionId))
      && pending.exerciseId === this.pickString(booking.vivaExerciseId)
      && pending.studioId === this.pickString(booking.vivaStudioId)
      && pending.widgetId === (this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId)
      && Boolean(pending.selectedPurchaseOptionId)
      && (pending.productType === 'SERVICE' || pending.productType === 'SUBSCRIPTION')
      && pending.amountMinor !== undefined
      && Number.isSafeInteger(pending.amountMinor)
      && pending.amountMinor >= 0
      && pending.currency === 'RUB'
      && snapshot?.activityType === 'TOURNAMENT'
      && snapshot.activityId === tournament.id
      && snapshot.playerId === normalizedPhone
      && (snapshot.result === 'ALLOWED' || snapshot.result === 'WARNING')
      && Boolean(snapshot.decisionId)
      && Boolean(snapshot.evaluatedAt)
    );
  }

  private isPreparedPendingJoinTransactionBoundToTournament(
    pending: PendingJoinPayment,
    tournament: CustomTournament,
    normalizedPhone: string,
    selectedPurchaseOptionId: string
  ): boolean {
    const booking = this.resolveBookingConfig(tournament);
    const snapshot = pending.eligibilitySnapshot;
    return pending.state === 'PROVIDER_CREATE_PENDING'
      && !pending.providerCreateAttemptedAt
      && !pending.providerTransactionId
      && pending.operationType === 'TRANSACTION'
      && pending.phone === normalizedPhone
      && pending.exerciseId === this.pickString(booking.vivaExerciseId)
      && pending.studioId === this.pickString(booking.vivaStudioId)
      && pending.widgetId === (this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId)
      && pending.selectedPurchaseOptionId === selectedPurchaseOptionId
      && (pending.productType === 'SERVICE' || pending.productType === 'SUBSCRIPTION')
      && pending.currency === 'RUB'
      && snapshot?.activityType === 'TOURNAMENT'
      && snapshot.activityId === tournament.id
      && snapshot.playerId === normalizedPhone
      && (snapshot.result === 'ALLOWED' || snapshot.result === 'WARNING')
      && Boolean(snapshot.decisionId)
      && Boolean(snapshot.evaluatedAt);
  }

  private isPendingJoinPaymentReusable(
    pending: PendingJoinPayment,
    tournament: CustomTournament,
    normalizedPhone: string
  ): pending is PendingJoinPayment & { checkoutUrl: string } {
    return pending.state === 'PENDING_PAYMENT'
      && this.isPendingJoinPaymentBoundToTournament(pending, tournament, normalizedPhone)
      && Boolean(pending.checkoutUrl && this.isHttpUrl(pending.checkoutUrl))
      && this.isFutureIsoDateTime(pending.paymentExpiresAt);
  }

  private occupiedTournamentSeats(tournament: CustomTournament): number {
    const booked = new Set(tournament.participants.flatMap(participant =>
      participant.vivaBookingId ? [participant.vivaBookingId] : []));
    return tournament.participants.length + this.getPendingJoinPayments(tournament).filter(payment => {
      const bookingId = payment.copayBookingId ?? payment.providerBookingId;
      return this.isCapacityHoldingPendingJoinPayment(payment) && (!bookingId || !booked.has(bookingId));
    }).length;
  }

  private isCapacityHoldingPendingJoinPayment(pending: PendingJoinPayment): boolean {
    return pending.state === undefined
      || pending.state === 'PROVIDER_CREATE_PENDING'
      || pending.state === 'PROVIDER_RESULT_UNKNOWN'
      || pending.state === 'PENDING_PAYMENT'
      || pending.state === 'BOOKING_CREATION_IN_PROGRESS'
      || pending.state === 'PAID_PENDING_FINALIZATION';
  }

  private hasDurableVerifiedPayment(
    pending: PendingJoinPayment,
    tournament: CustomTournament,
    normalizedPhone: string
  ): boolean {
    const evidence = pending.verifiedPayment;
    return pending.state === 'PAID_PENDING_FINALIZATION'
      && this.isPendingJoinPaymentBoundToTournament(pending, tournament, normalizedPhone)
      && evidence?.provider === 'VIVA'
      && evidence.operationType === pending.operationType
      && evidence.operationId === (
        pending.operationType === 'TRANSACTION'
          ? pending.providerTransactionId
          : pending.transactionId
      )
      && (evidence.operationType === 'TRANSACTION'
        ? evidence.status === 'PAID'
        : evidence.status === 'ACTIVE'
          && evidence.bookingId === pending.providerBookingId
          && evidence.clientId === pending.clientId
          && evidence.clientSubscriptionId === pending.selectedPurchaseOptionId)
      && evidence.exerciseId === pending.exerciseId
      && evidence.phone === normalizedPhone
      && evidence.amountMinor === pending.amountMinor
      && evidence.currency === pending.currency
      && Boolean(this.pickIsoString(evidence.verifiedAt));
  }

  private async markPendingJoinPaymentPaid(
    tournament: CustomTournament,
    pending: PendingJoinPayment,
    verification: NonNullable<VivaTransactionVerification['evidence']>
  ): Promise<{ tournament: CustomTournament; pending: PendingJoinPayment } | null> {
    if (
      !pending.exerciseId
      || pending.operationType !== 'TRANSACTION'
      || pending.amountMinor === undefined
      || pending.currency !== 'RUB'
      || !pending.providerTransactionId
      || verification.operationId !== pending.providerTransactionId
      || verification.status !== 'PAID'
    ) {
      return null;
    }
    const verifiedPayment: NonNullable<PendingJoinPayment['verifiedPayment']> = {
      provider: 'VIVA',
      operationType: 'TRANSACTION',
      operationId: pending.providerTransactionId,
      status: 'PAID',
      exerciseId: pending.exerciseId,
      phone: pending.phone,
      amountMinor: pending.amountMinor,
      currency: 'RUB',
      verifiedAt: verification.verifiedAt
    };
    const updated = await this.tournamentsPersistence.markPublicJoinPaymentPaid(
      tournament.id,
      pending.transactionId,
      pending.phone,
      verifiedPayment as unknown as Record<string, unknown>
    );
    if (!updated) {
      return null;
    }
    this.invalidatePublicDirectoryCache();
    const durablePending = this.findPendingJoinPayment(updated, pending.phone);
    if (!durablePending || !this.hasDurableVerifiedPayment(durablePending, updated, pending.phone)) {
      return null;
    }
    return { tournament: updated, pending: durablePending };
  }

  private async startPublicJoinSubscriptionBooking(
    tournament: CustomTournament,
    booking: TournamentBookingConfig,
    subscription: TournamentClientSubscription,
    normalizedPhone: string,
    normalizedLevel: string | undefined,
    input: JoinPurchaseTransactionInput,
    genderDecision: TournamentGenderDecision
  ): Promise<TournamentRegistrationResponse> {
    const clientId = this.pickString(input.clientId);
    const exerciseId = this.pickString(booking.vivaExerciseId);
    const studioId = this.pickString(booking.vivaStudioId);
    const widgetId = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    if (!clientId || !exerciseId || !studioId || !widgetId) {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Для безопасного списания абонемента не хватает server-side client/exercise binding.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug
      };
    }
    const pending: PendingJoinPayment = {
      transactionId: `subscription:${randomUUID()}`,
      state: 'PENDING_PAYMENT',
      operationType: 'SUBSCRIPTION_BOOKING',
      clientId,
      phone: normalizedPhone,
      name: this.pickString(input.name) ?? undefined,
      levelLabel: normalizedLevel,
      notes: this.pickString(input.notes) ?? undefined,
      selectedPurchaseOptionId: subscription.id,
      productType: 'SUBSCRIPTION',
      exerciseId,
      studioId,
      widgetId,
      amountMinor: 0,
      currency: 'RUB',
      paymentExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      eligibilitySnapshot: this.buildTournamentEligibilitySnapshot(
        tournament,
        normalizedPhone,
        normalizedLevel, genderDecision
      ),
      createdAt: new Date().toISOString()
    };
    if (!await this.savePendingJoinPayment(tournament, pending, genderDecision)) {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Место уже занято или другая операция записи выполняется.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug
      };
    }
    const reservedTournament = await this.requireCustomBySlug(tournament.slug);
    const reservedPending = this.findPendingJoinPayment(reservedTournament, normalizedPhone);
    if (!reservedPending) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    return this.continuePublicJoinSubscriptionBooking(
      reservedTournament,
      reservedPending,
      input
    );
  }

  private async continuePublicJoinSubscriptionBooking(
    tournament: CustomTournament,
    pending: PendingJoinPayment,
    input: Pick<JoinPurchaseTransactionInput, 'vivaAuthorizationHeader' | 'name' | 'levelLabel'>
  ): Promise<TournamentRegistrationResponse> {
    if (
      pending.operationType !== 'SUBSCRIPTION_BOOKING'
      || (
        pending.state !== 'PENDING_PAYMENT'
        && pending.state !== 'BOOKING_CREATION_IN_PROGRESS'
      )
      || !pending.clientId
      || !pending.exerciseId
      || !pending.selectedPurchaseOptionId
    ) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    const clientSubscriptionId = pending.selectedPurchaseOptionId;

    let providerBookingId = pending.providerBookingId;
    if (!providerBookingId) {
      const discovered = await this.findVerifiedVivaSubscriptionBooking(pending, undefined);
      if (discovered.status === 'FOUND') {
        providerBookingId = discovered.bookingId;
      } else {
        if (
          pending.state === 'BOOKING_CREATION_IN_PROGRESS'
          || discovered.status !== 'NOT_FOUND'
        ) {
          return this.buildPaidJoinRecoveryRequired(tournament);
        }
        const claimId = randomUUID();
        const claimedAt = new Date().toISOString();
        const claimed = await this.tournamentsPersistence.claimPublicJoinSubscriptionBooking(
          tournament.id,
          pending.transactionId,
          pending.phone,
          claimId,
          claimedAt,
          new Date(Date.now() + 5 * 60_000).toISOString()
        );
        const claimedPending = claimed
          ? this.findPendingJoinPayment(claimed, pending.phone)
          : null;
        if (
          !claimed
          || !claimedPending
          || claimedPending.state !== 'BOOKING_CREATION_IN_PROGRESS'
          || claimedPending.bookingClaimId !== claimId
          || !this.isPendingJoinPaymentBoundToTournament(claimedPending, claimed, pending.phone)
        ) {
          return this.buildPaidJoinRecoveryRequired(tournament);
        }
        tournament = claimed;
        pending = claimedPending;
        const created = await this.createVivaJoinBookingWithSubscription({
          booking: this.resolveBookingConfig(tournament),
          phone: pending.phone,
          clientSubscriptionId,
          authorizationHeader: input.vivaAuthorizationHeader
        });
        providerBookingId = created.bookingId;
      }
      if (!providerBookingId) {
        return this.buildPaidJoinRecoveryRequired(tournament);
      }
      const bound = await this.tournamentsPersistence.bindPublicJoinSubscriptionBooking(
        tournament.id,
        pending.transactionId,
        pending.phone,
        providerBookingId
      );
      if (!bound) {
        return this.buildPaidJoinRecoveryRequired(tournament);
      }
      tournament = bound;
      const rebound = this.findPendingJoinPayment(bound, pending.phone);
      if (!rebound) {
        return this.buildPaidJoinRecoveryRequired(tournament);
      }
      pending = rebound;
    }

    const verified = await this.findVerifiedVivaSubscriptionBooking(
      pending,
      providerBookingId
    );
    if (verified.status !== 'FOUND') {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    if (!pending.exerciseId) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    const verifiedPayment: NonNullable<PendingJoinPayment['verifiedPayment']> = {
      provider: 'VIVA',
      operationType: 'SUBSCRIPTION_BOOKING',
      operationId: pending.transactionId,
      bookingId: verified.bookingId,
      clientId: pending.clientId,
      clientSubscriptionId: pending.selectedPurchaseOptionId,
      status: 'ACTIVE',
      exerciseId: pending.exerciseId,
      phone: pending.phone,
      amountMinor: 0,
      currency: 'RUB',
      verifiedAt: new Date().toISOString()
    };
    const marked = await this.tournamentsPersistence.markPublicJoinPaymentPaid(
      tournament.id,
      pending.transactionId,
      pending.phone,
      verifiedPayment as unknown as Record<string, unknown>
    );
    if (!marked) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    const durablePending = this.findPendingJoinPayment(marked, pending.phone);
    if (!durablePending || !this.hasDurableVerifiedPayment(durablePending, marked, pending.phone)) {
      return this.buildPaidJoinRecoveryRequired(tournament);
    }
    return this.finalizePaidPublicJoin(marked, durablePending, {
      fallbackName: input.name,
      fallbackLevelLabel: input.levelLabel
    });
  }

  private async findVerifiedVivaSubscriptionBooking(
    pending: PendingJoinPayment,
    expectedBookingId: string | undefined
  ): Promise<
    | { status: 'FOUND'; bookingId: string }
    | { status: 'NOT_FOUND' | 'AMBIGUOUS' | 'UNAVAILABLE' }
  > {
    if (
      !this.vivaAdminService
      || !pending.exerciseId
      || !pending.clientId
      || !pending.selectedPurchaseOptionId
    ) {
      return { status: 'UNAVAILABLE' };
    }
    try {
      const records = await this.vivaAdminService.listExerciseBookings(pending.exerciseId);
      const matches = records.filter((item) => {
        const record = this.toRecord(item) ?? {};
        const client = this.toRecord(record.client) ?? {};
        const exercise = this.toRecord(record.exercise) ?? {};
        const subscription = this.toRecord(record.subscription) ?? {};
        const bookingId = this.pickString(record.bookingId)
          ?? this.pickString(record.id)
          ?? this.pickString(record.uuid);
        const exerciseId = this.pickString(record.exerciseId) ?? this.pickString(exercise.id);
        const clientId = this.pickString(record.clientId) ?? this.pickString(client.id);
        const clientPhone = this.normalizePhone(
          record.clientPhone ?? record.phone ?? client.phone ?? client.phoneNumber
        );
        const clientSubscriptionId = this.pickString(record.clientSubscriptionId)
          ?? this.pickString(record.subscriptionId)
          ?? this.pickString(subscription.id);
        const paymentType = this.pickString(
          record.paymentType ?? record.detailedPaymentType
        )?.toUpperCase();
        return Boolean(
          bookingId
          && (!expectedBookingId || bookingId === expectedBookingId)
          && exerciseId === pending.exerciseId
          && clientId === pending.clientId
          && clientPhone === pending.phone
          && clientSubscriptionId === pending.selectedPurchaseOptionId
          && paymentType === 'SUBSCRIPTION'
          && record.isCancelled === false
          && record.cancelled === false
        );
      });
      if (matches.length === 0) {
        return { status: 'NOT_FOUND' };
      }
      if (matches.length !== 1) {
        return { status: 'AMBIGUOUS' };
      }
      const match = this.toRecord(matches[0]) ?? {};
      const bookingId = this.pickString(match.bookingId)
        ?? this.pickString(match.id)
        ?? this.pickString(match.uuid);
      return bookingId
        ? { status: 'FOUND', bookingId }
        : { status: 'UNAVAILABLE' };
    } catch (error) {
      this.logger.warn(
        `Failed to verify Viva subscription booking: ${this.summarizeLogError(error)}`
      );
      return { status: 'UNAVAILABLE' };
    }
  }

  private buildPaidJoinRecoveryRequired(
    tournament: CustomTournament
  ): TournamentRegistrationResponse {
    return {
      ok: false,
      code: 'BOOKING_FAILED',
      message: 'Оплата подтверждена, но durable recovery пока не зафиксирован. Повторите проверку позже.',
      tournamentId: tournament.id,
      tournamentSlug: tournament.slug
    };
  }

  private async finalizePaidPublicJoin(
    tournament: CustomTournament,
    pending: PendingJoinPayment,
    fallback: {
      fallbackName?: string;
      fallbackLevelLabel?: string;
    }
  ): Promise<TournamentRegistrationResponse> {
    if (!this.isTournamentRegistrationOpen(tournament)) {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Турнир закрыт или отменён. Оплата подтверждена, требуется ручное урегулирование.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug
      };
    }
    const maxPlayers = Math.max(2, Number(tournament.maxPlayers || 0) || 8);
    if (tournament.participants.length >= maxPlayers) {
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Зарезервированное место не удалось подтвердить. Оплата сохранена для recovery.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug
      };
    }

    const paidAt = new Date().toISOString();
    const participant = await this.enrichTournamentParticipantWithViva({
      id: pending.transactionId,
      name: pending.name ?? fallback.fallbackName ?? pending.phone,
      phone: pending.phone,
      levelLabel: pending.levelLabel ?? fallback.fallbackLevelLabel,
      gender: pending.eligibilitySnapshot?.genderDecision?.playerGender ?? 'MIXED',
      paymentStatus: 'PAID',
      status: 'REGISTERED',
      registeredAt: paidAt,
      paidAt,
      notes: pending.notes
    });
    const finalized = await this.tournamentsPersistence.finalizePublicJoinPayment(
      tournament.id,
      pending.transactionId,
      pending.phone,
      participant
    );
    if (!finalized) {
      const current = await this.requireCustomBySlug(tournament.slug);
      const existing = this.findParticipantByPhone(current.participants, pending.phone);
      if (existing) {
        return {
          ok: true,
          code: 'ALREADY_REGISTERED',
          message: 'Оплата уже была подтверждена, игрок записан в турнир.',
          tournamentId: current.id,
          tournamentSlug: current.slug,
          participant: existing
        };
      }
      return {
        ok: false,
        code: 'BOOKING_FAILED',
        message: 'Оплата подтверждена, но финализация временно не завершена. Повторите recovery.',
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug
      };
    }
    this.invalidatePublicDirectoryCache();
    return {
      ok: true,
      code: 'REGISTERED',
      message: 'Оплата подтверждена, игрок записан в турнир.',
      tournamentId: tournament.id,
      tournamentSlug: tournament.slug,
      participant
    };
  }

  private async savePendingJoinPayment(
    tournament: CustomTournament,
    pending: PendingJoinPayment,
    admissionRule?: TournamentAdmissionRule
  ): Promise<boolean> {
    const enrichedPending = await this.enrichPendingJoinPaymentWithViva(pending);
    const reserved = await this.tournamentsPersistence.reservePublicJoinPayment(
      tournament.id,
      enrichedPending as unknown as Record<string, unknown>, admissionRule
    );
    if (reserved) {
      this.invalidatePublicDirectoryCache();
    }
    return Boolean(reserved);
  }

  private normalizeClientSubscriptions(value: unknown): TournamentClientSubscription[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const subscriptions: TournamentClientSubscription[] = [];
    value.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        return;
      }
      const record = item as Record<string, unknown>;
      const label = this.pickString(record.label) ?? this.pickString(record.name);
      if (!label) {
        return;
      }
      subscriptions.push({
        id:
          this.pickString(record.id)
          ?? this.pickString(record.subscriptionId)
          ?? `client-sub-${index + 1}`,
        label,
        remainingUses: this.pickNumber(record.remainingUses ?? record.remaining ?? record.uses),
        description: this.pickString(record.description) ?? undefined,
        validUntil: this.pickString(record.validUntil ?? record.expiresAt) ?? undefined,
        compatibleTournamentTypes: this.pickStringArray(
          record.compatibleTournamentTypes ?? record.tournamentTypes
        ),
        compatibleAccessLevels: this.pickStringArray(
          record.compatibleAccessLevels ?? record.accessLevels
        ),
        productType: this.normalizeVivaProductType(record.productType ?? record.type)
      });
    });
    return subscriptions;
  }

  private mergeClientSubscriptions(
    left: TournamentClientSubscription[],
    right: TournamentClientSubscription[]
  ): TournamentClientSubscription[] {
    const merged = new Map<string, TournamentClientSubscription>();
    [...left, ...right].forEach((item) => {
      const key = item.id || item.label;
      if (!key) {
        return;
      }
      merged.set(key, {
        ...(merged.get(key) ?? {}),
        ...item
      });
    });
    return Array.from(merged.values());
  }

  private async fetchVivaBookingSubscriptions(
    tournament: CustomTournament,
    phone: string
  ): Promise<TournamentClientSubscription[]> {
    const booking = this.resolveBookingConfig(tournament);
    const exerciseId = this.pickString(booking.vivaExerciseId);
    if (!exerciseId) {
      return [];
    }

    try {
      const url = new URL(
        `/api/v1/exercises/${encodeURIComponent(exerciseId)}/bookings/payment-types`,
        `${this.vivaEndUserApiBaseUrl}/`
      );
      url.searchParams.set('phone', phone);
      const response = await fetch(url.toString(), {
        headers: {
          Accept: 'application/json'
        },
        signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
      });
      if (!response.ok) {
        return [];
      }
      const payload = (await response.json().catch(() => null)) as unknown;
      const record = this.toRecord(payload) ?? {};
      return this.normalizeVivaPaymentTypeSubscriptions(record.subscriptions);
    } catch (error) {
      this.logger.warn(
        `Failed to load Viva payment types for tournament ${tournament.id}: ${this.summarizeLogError(error)}`
      );
      return [];
    }
  }

  private async fetchVivaJoinPurchaseOptions(
    tournament: CustomTournament,
    options?: {
      throwOnError?: boolean;
      snapshot?: boolean;
    }
  ): Promise<TournamentPurchaseOption[]> {
    const booking = this.resolveBookingConfig(tournament);
    const widgetId = this.pickString(booking.vivaWidgetId) ?? this.vivaEndUserWidgetId;
    const exerciseId = this.pickString(booking.vivaExerciseId);
    if (!widgetId || !exerciseId) {
      if (options?.throwOnError) throw new Error('Missing Viva product catalog identity');
      return [];
    }

    try {
      const loadCatalog = async (
        path: string,
        productType: 'SUBSCRIPTION' | 'ONE_TIME'
      ): Promise<TournamentPurchaseOption[]> => {
        const url = new URL(
          `/end-user/api/v2/${encodeURIComponent(widgetId)}/products/${path}`,
          `${this.vivaEndUserApiBaseUrl}/`
        );
        url.searchParams.set('exerciseId', exerciseId);
        const response = await fetch(url.toString(), {
          headers: { Accept: 'application/json' },
          signal: this.buildAbortSignal(this.vivaEndUserRequestTimeoutMs)
        });
        if (!response.ok) {
          if (options?.throwOnError) {
            throw new Error(
              `Viva product catalog ${path} failed with status ${response.status}`
            );
          }
          return [];
        }
        const payload = (await response.json().catch(() => null)) as unknown;
        const record = this.toRecord(payload);
        const list =
          (record && (record.items ?? record.products ?? record.result ?? record.data))
          ?? payload;
        const normalized = this.normalizeVivaProductCatalog(list, productType, options?.snapshot);
        if (options?.throwOnError && (!Array.isArray(list) || normalized.length !== list.length)) {
          throw new Error(`Viva product catalog ${path} returned incomplete data`);
        }
        return normalized;
      };

      const [subscriptions, oneTimes] = await Promise.all([
        loadCatalog('subscriptions', 'SUBSCRIPTION'),
        loadCatalog('one-times', 'ONE_TIME')
      ]);
      const merged = new Map<string, TournamentPurchaseOption>();
      [...subscriptions, ...oneTimes].forEach((item) => {
        merged.set(item.id, item);
      });
      return Array.from(merged.values());
    } catch (error) {
      if (options?.throwOnError) {
        throw error;
      }
      this.logger.warn(
        `Failed to load Viva product catalog for tournament ${tournament.id}: ${this.summarizeLogError(error)}`
      );
      return [];
    }
  }

  private normalizeVivaPaymentTypeSubscriptions(value: unknown): TournamentClientSubscription[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .map((item, index): TournamentClientSubscription | null => {
        const record = this.toRecord(item);
        if (!record) {
          return null;
        }
        const label = this.pickString(record.name) ?? this.pickString(record.label);
        if (!label) {
          return null;
        }
        const visitsLeft = this.pickNumber(record.visitsLeft ?? record.remainingUses);
        const minutesLeft = this.pickNumber(record.availableMinutes);
        const remainingUses =
          visitsLeft !== undefined
            ? visitsLeft
            : minutesLeft !== undefined && minutesLeft > 0
              ? 1
              : undefined;
        return {
          id:
            this.pickString(record.id)
            ?? this.pickString(record.subscriptionId)
            ?? `viva-sub-${index + 1}`,
          label,
          remainingUses,
          validUntil: this.pickString(record.expirationDate ?? record.validUntil) ?? undefined,
          productType: 'SUBSCRIPTION'
        };
      })
      .filter((item): item is TournamentClientSubscription => Boolean(item));
  }

  private resolveSelectedClientSubscription(
    subscriptions: TournamentClientSubscription[],
    selectedSubscriptionId?: string
  ): TournamentClientSubscription | null {
    if (subscriptions.length === 0) {
      return null;
    }
    const selectedId = this.pickString(selectedSubscriptionId);
    if (selectedId) {
      return subscriptions.find((item) => item.id === selectedId) ?? null;
    }
    return subscriptions[0];
  }

  private isSubscriptionCompatible(
    subscription: TournamentClientSubscription,
    booking: TournamentBookingConfig,
    tournament: CustomTournament,
    levelLabel?: string
  ): boolean {
    const hasRemainingUses =
      subscription.remainingUses === undefined || subscription.remainingUses > 0;
    if (!hasRemainingUses) {
      return false;
    }

    const normalizedSubscriptionLabel = subscription.label.trim().toLowerCase();
    const normalizedLevel = this.normalizeLevel(levelLabel) ?? undefined;
    const matchingRule =
      booking.acceptedSubscriptions.find((rule) => {
        const sameId = rule.id === subscription.id;
        const sameLabel = rule.label.trim().toLowerCase() === normalizedSubscriptionLabel;
        return sameId || sameLabel;
      }) ?? null;

    const ruleOrSubscriptionTypes =
      matchingRule?.compatibleTournamentTypes ?? subscription.compatibleTournamentTypes;
    if (
      Array.isArray(ruleOrSubscriptionTypes)
      && ruleOrSubscriptionTypes.length > 0
      && !ruleOrSubscriptionTypes.includes(tournament.tournamentType)
    ) {
      return false;
    }

    const ruleOrSubscriptionLevels =
      matchingRule?.compatibleAccessLevels ?? subscription.compatibleAccessLevels;
    if (
      Array.isArray(ruleOrSubscriptionLevels)
      && ruleOrSubscriptionLevels.length > 0
      && (!normalizedLevel || !this.isLevelAllowedByList(normalizedLevel, ruleOrSubscriptionLevels))
    ) {
      return false;
    }

    if (booking.acceptedSubscriptions.length === 0) {
      return true;
    }

    return matchingRule !== null;
  }

  private readClientSubscriptionsFromInput(input: RegistrationInput): TournamentClientSubscription[] {
    return this.normalizeClientSubscriptions((input as RegistrationInput & {
      subscriptions?: TournamentClientSubscription[];
    }).subscriptions);
  }

  private composeRegistrationNotes(
    notes: string | undefined,
    payment: TournamentJoinPaymentState,
    selectedPurchaseOptionId?: string
  ): string | undefined {
    const chunks: string[] = [];
    if (notes) {
      chunks.push(notes);
    }
    if (payment.code === 'SUBSCRIPTION_AVAILABLE' && payment.selectedSubscription?.label) {
      chunks.push(`Абонемент списан: ${payment.selectedSubscription.label}`);
    }
    if (payment.code === 'PURCHASE_REQUIRED' && selectedPurchaseOptionId) {
      chunks.push(`Покупка подтверждена: ${selectedPurchaseOptionId}`);
    }
    return chunks.length > 0 ? chunks.join(' | ') : undefined;
  }

  private describeTournamentLevelRange(accessLevels: string[]): string {
    const descriptors = accessLevels
      .map((item) => this.parseLevelDescriptor(item))
      .filter((item): item is TournamentLevelDescriptor => Boolean(item))
      .sort((left, right) => left.rank - right.rank);
    if (descriptors.length === 0) {
      return 'без ограничений по уровню';
    }
    if (descriptors.length === 1) {
      return descriptors[0].label;
    }
    return `${descriptors[0].label} - ${descriptors[descriptors.length - 1].label}`;
  }

  private async publishTournamentToSelectedCommunities(
    tournament: CustomTournament,
    actor?: TournamentActor
  ): Promise<void> {
    if (!this.communitiesService) {
      return;
    }

    if (this.isCanceledTournamentStatus(tournament.status)) {
      return;
    }

    const communityIds = this.normalizePublicationCommunityIds(tournament.publicationCommunityIds);
    if (communityIds.length === 0) {
      return;
    }

    for (const communityId of communityIds) {
      try {
        const existingFeedItem = await this.findTournamentFeedItemInCommunity(
          communityId,
          tournament
        );
        const payload = this.buildTournamentCommunityFeedPayload(tournament);
        if (existingFeedItem) {
          await this.communitiesService.updateFeedItem(communityId, existingFeedItem.id, {
            ...payload,
            actor: this.toCommunityActor(actor)
          });
          continue;
        }

        await this.communitiesService.createFeedItem(communityId, {
          ...payload,
          actor: this.toCommunityActor(actor)
        });
      } catch (error) {
        this.logger.warn(
          `Failed to sync tournament ${tournament.id} to community ${communityId}: ${String(error)}`
        );
      }
    }
  }

  private async findTournamentFeedItemInCommunity(
    communityId: string,
    tournament: CustomTournament
  ): Promise<CommunityFeedItem | null> {
    if (!this.communitiesService) {
      return null;
    }

    try {
      const items = await this.communitiesService.listFeedItems(communityId);
      return items.find((item) => this.isTournamentFeedItem(item, tournament)) ?? null;
    } catch (error) {
      this.logger.warn(
        `Failed to check tournament ${tournament.id} feed item in community ${communityId}: ${String(error)}`
      );
      return null;
    }
  }

  private isTournamentFeedItem(item: CommunityFeedItem, tournament: CustomTournament): boolean {
    if (item.kind !== 'TOURNAMENT') {
      return false;
    }

    const rawDetails = this.toRecord(item.details) ?? {};
    const nestedDetails = this.toRecord(rawDetails.details) ?? {};
    const details = {
      ...rawDetails,
      ...nestedDetails
    };

    return Boolean(
      (tournament.id && this.pickString(details.tournamentId) === tournament.id) ||
      (tournament.slug && this.pickString(details.tournamentSlug) === tournament.slug) ||
      (tournament.publicUrl && this.pickString(details.publicUrl) === tournament.publicUrl)
    );
  }

  private buildTournamentCommunityFeedPayload(tournament: CustomTournament) {
    const skin = tournament.skin ?? {};
    const publicTournament = this.toPublicView(tournament);
    const tags = Array.from(
      new Set(
        [
          ...(Array.isArray(skin.tags) ? skin.tags : []),
          'турнир'
        ]
          .map((item) => this.pickString(item))
          .filter((item): item is string => Boolean(item))
      )
    );

    return {
      kind: 'TOURNAMENT' as const,
      title: this.pickString(skin.title) ?? tournament.name,
      body: this.pickString(skin.description) ?? undefined,
      previewLabel: [
        this.pickString(skin.subtitle) ?? tournament.studioName,
        this.formatPublicFeedDate(tournament.startsAt)
      ]
        .filter((item): item is string => Boolean(item))
        .join(' · ') || undefined,
      ctaLabel: this.pickString(skin.ctaLabel) ?? 'Записаться',
      imageUrl: this.pickNullableString(skin.imageUrl) ?? null,
      startAt: this.pickIsoString(tournament.startsAt),
      endAt: this.pickIsoString(tournament.endsAt),
      stationName: this.pickString(tournament.studioName) ?? undefined,
      courtName: this.pickString(tournament.courtName) ?? undefined,
      locationName: this.pickString(tournament.locationName) ?? undefined,
      levelLabel: this.describeTournamentLevelRange(tournament.accessLevels),
      participants: tournament.participants.slice(0, 8).map((participant) => ({
        id: participant.id,
        name: participant.name,
        avatar: participant.avatarUrl ?? null,
        levelLabel: participant.levelLabel
      })),
      tags,
      details: {
        tournamentId: tournament.id,
        tournamentSlug: tournament.slug,
        publicUrl: tournament.publicUrl,
        joinUrl: publicTournament.joinUrl,
        cardVariant: 'TOURNAMENTS_SHOWCASE_COMPACT',
        tournamentType: tournament.tournamentType,
        gender: tournament.gender,
        accessLevels: tournament.accessLevels,
        startsAt: tournament.startsAt,
        endsAt: tournament.endsAt,
        studioName: tournament.studioName,
        courtName: tournament.courtName,
        locationName: tournament.locationName,
        trainerName: tournament.trainerName,
        trainerAvatarUrl: tournament.trainerAvatarUrl ?? null,
        maxPlayers: tournament.maxPlayers,
        participantsCount: Math.max(
          tournament.participants.length,
          Number(tournament.participantsCount || 0) || 0
        ),
        waitlistCount: tournament.waitlist.length,
        skin,
        publicTournament,
        source: 'TOURNAMENT_SERVICE'
      }
    };
  }

  private normalizePublicationCommunityIds(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return Array.from(
      new Set(
        value
          .map((item) => this.pickString(item))
          .filter((item): item is string => Boolean(item))
      )
    );
  }

  private toCommunityActor(actor?: TournamentActor): { id?: string; name?: string } | undefined {
    const id = this.pickString(actor?.id);
    const name = this.pickString(actor?.name) ?? this.pickString(actor?.login);
    return id || name ? { ...(id ? { id } : {}), ...(name ? { name } : {}) } : undefined;
  }

  private pickIsoString(value: unknown): string | undefined {
    const text = this.pickString(value);
    if (!text || !Number.isFinite(Date.parse(text))) {
      return undefined;
    }
    return text;
  }

  private formatPublicFeedDate(value: unknown): string | undefined {
    const text = this.pickIsoString(value);
    if (!text) {
      return undefined;
    }

    const formatter = new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Moscow'
    });
    return formatter.format(new Date(text));
  }

  private toPublicView(tournament: CustomTournament): TournamentPublicView {
    const sourceTournamentSnapshot =
      tournament.details && typeof tournament.details === 'object'
        ? (tournament.details.sourceTournamentSnapshot as Record<string, unknown> | undefined)
        : undefined;
    const publicName = this.pickString(tournament.skin?.title) ?? tournament.name;
    const participantsCount = Math.max(
      tournament.participants.length,
      Number(tournament.participantsCount || 0) || 0,
      this.pickNumber(sourceTournamentSnapshot?.participantsCount) ?? 0
    );
    const publicParticipants = this.buildDisplayTournamentParticipants(tournament);

    return {
      id: tournament.id,
      slug: tournament.slug,
      publicUrl: tournament.publicUrl,
      joinUrl: this.buildPublicJoinUrl(tournament.publicUrl),
      exerciseId: tournament.exerciseId,
      name: publicName,
      tournamentType: tournament.tournamentType,
      tournamentTypeBadgeLabel: this.formatTournamentTypeBadgeLabel(tournament),
      gender: tournament.gender,
      accessLevels: tournament.accessLevels,
      levelAdmission: describeTournamentLevelRule(tournament, this.tournamentLevelMode()),
      startsAt: tournament.startsAt,
      endsAt: tournament.endsAt,
      studioName: tournament.studioName,
      courtName: tournament.courtName,
      locationName: tournament.locationName,
      trainerName: tournament.trainerName,
      trainerAvatarUrl: tournament.trainerAvatarUrl ?? null,
      participantsCount,
      paidParticipantsCount: tournament.participants.filter(
        (item) => item.paymentStatus === 'PAID'
      ).length,
      waitlistCount: tournament.waitlist.length,
      maxPlayers: tournament.maxPlayers,
      participants: publicParticipants.map((participant) =>
        this.toPublicParticipantView(participant)
      ),
      waitlist: tournament.waitlist.map((participant) =>
        this.toPublicParticipantView(participant)
      ),
      registrationOpen: this.isTournamentRegistrationOpen(tournament),
      allowedManagerPhonesCount: tournament.allowedManagerPhones.length,
      skin: tournament.skin,
      pricePopover: tournament.pricePopover,
      hasFriendlySubscriptionTag: tournament.hasFriendlySubscriptionTag,
      summerSubscriptionOffer: tournament.summerSubscriptionOffer,
      pricingSnapshotStatus: tournament.pricingSnapshotStatus,
      pricingSnapshotUpdatedAt: tournament.pricingSnapshotUpdatedAt,
      pricingSnapshotVersion: tournament.pricingSnapshotVersion,
      booking: this.resolveBookingConfig(tournament),
      sourceTournamentId: tournament.sourceTournamentId,
      sourceTournament: sourceTournamentSnapshot
        ? {
            id: this.pickString(sourceTournamentSnapshot.id) ?? tournament.sourceTournamentId ?? '',
            source: (this.pickString(sourceTournamentSnapshot.source) ?? 'VIVA') as Tournament['source'],
            name: this.pickString(sourceTournamentSnapshot.name) ?? tournament.name,
            status:
              ((this.pickString(sourceTournamentSnapshot.status) ?? TournamentStatus.UNKNOWN) as TournamentStatus),
            startsAt: this.pickString(sourceTournamentSnapshot.startsAt) ?? undefined,
            endsAt: this.pickString(sourceTournamentSnapshot.endsAt) ?? undefined,
            studioName: this.pickString(sourceTournamentSnapshot.studioName) ?? undefined,
            courtName: this.pickString(sourceTournamentSnapshot.courtName) ?? undefined,
            locationName: this.pickString(sourceTournamentSnapshot.locationName) ?? undefined,
            trainerName: this.pickString(sourceTournamentSnapshot.trainerName) ?? undefined,
            exerciseTypeId: this.pickString(sourceTournamentSnapshot.exerciseTypeId) ?? undefined
          }
        : undefined
    };
  }

  private formatTournamentTypeBadgeLabel(tournament: CustomTournament): string {
    const typeText = this.pickString(tournament.tournamentType) ?? '';
    const mode = this.pickString(tournament.mechanics?.config?.mode) ?? '';
    const haystack = `${typeText} ${mode}`.toLowerCase();
    const isMexicano = /мексикано|mexicano/.test(haystack);
    const isTeam = /парн|team_/.test(haystack);
    const isSpicy = /спайси|spicy/.test(haystack);
    const baseLabel = isMexicano ? 'Мексикано' : 'Американо';
    const modifiers = [
      isTeam ? 'парный' : '',
      isSpicy ? 'спайси' : ''
    ].filter(Boolean);

    return [baseLabel, ...modifiers].join(' · ');
  }

  private toPublicParticipantView(
    participant: TournamentParticipant
  ): Pick<TournamentParticipant, 'id' | 'name' | 'levelLabel' | 'avatarUrl' | 'gender' | 'paymentStatus' | 'status'> {
    return {
      id: participant.id,
      name: participant.name,
      levelLabel: participant.levelLabel,
      avatarUrl: participant.avatarUrl,
      gender: participant.gender,
      paymentStatus: participant.paymentStatus,
      status: participant.status
    };
  }

  private buildDisplayTournamentParticipants(tournament: CustomTournament): TournamentParticipant[] {
    const participants = [...tournament.participants];
    if (participants.length > 0) {
      return participants;
    }
    const seen = new Set<string>();
    participants.forEach((participant) => {
      const key = this.buildParticipantKey(participant);
      if (key) {
        seen.add(key);
      }
    });

    this.getPendingJoinPayments(tournament)
      .filter((payment) => !payment.ownerSubscription && this.isCapacityHoldingPendingJoinPayment(payment))
      .forEach((payment, index) => {
        const participant = this.pendingJoinPaymentToParticipant(payment, index);
        const participantKey = this.buildParticipantKey(participant);
        if (participantKey && seen.has(participantKey)) {
          return;
        }
        if (participantKey) {
          seen.add(participantKey);
        }
        const key = participant.id ? `pending:${participant.id}` : '';
        if (key && seen.has(key)) {
          return;
        }
        if (key) {
          seen.add(key);
        }
        participants.push(participant);
      });

    return participants;
  }

  private completedFprBookings(tournament: CustomTournament): Map<string, string> {
    const rows = this.toRecord(this.toRecord(tournament.details)?.booking)?.pendingJoinPayments;
    const result = new Map<string, string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.state === 'OWNER_COMPLETED' && row.ownerCommand?.kind === 'FPR_V5'
        && typeof row.providerTransactionId === 'string' && row.providerTransactionId
        && typeof row.providerBookingId === 'string' && row.providerBookingId
        && row.providerBookingId === row.fprBookingId && !row.fprRebooking) {
        result.set(`owner:${row.transactionId}`, row.providerBookingId);
      }
    }
    return result;
  }

  private completedCopayBookings(tournament: CustomTournament): Map<string, string> {
    const rows = this.toRecord(this.toRecord(tournament.details)?.booking)?.pendingJoinPayments;
    const result = new Map<string, string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.state === 'OWNER_COMPLETED' && row.ownerCommand?.kind === 'SUBSCRIPTION'
        && row.ownerReceipt?.kind === 'COPAY' && typeof row.providerBookingId === 'string'
        && row.providerBookingId === row.ownerReceipt.bookingId) {
        result.set(`owner:${row.transactionId}`, row.providerBookingId);
      }
    }
    return result;
  }

  private getPendingJoinPayments(tournament: CustomTournament): PendingJoinPayment[] {
    const details = this.toRecord(tournament.details) ?? {};
    const booking = this.toRecord(details.booking) ?? {};
    const pending = Array.isArray(booking.pendingJoinPayments) ? booking.pendingJoinPayments : [];
    return pending
      .map((item): PendingJoinPayment | null => {
        return this.parsePendingJoinPayment(this.toRecord(item));
      })
      .filter((item): item is PendingJoinPayment => Boolean(item));
  }

  private pendingJoinPaymentToParticipant(
    payment: PendingJoinPayment,
    index: number
  ): TournamentParticipant {
    return {
      id: payment.transactionId,
      name: payment.name ?? `Заявка ${index + 1}`,
      phone: payment.phone,
      avatarUrl: payment.avatarUrl,
      levelLabel: payment.levelLabel,
      paymentStatus: 'UNPAID',
      status: 'REGISTERED',
      registeredAt: payment.createdAt,
      notes: 'Ожидает оплаты'
    };
  }

  private buildPublicJoinUrl(publicUrl: string): string {
    const normalized = String(publicUrl ?? '')
      .trim()
      .replace(/\/+$/, '');
    return normalized ? `${normalized}/join` : '';
  }

  private isTournamentRegistrationOpen(tournament: CustomTournament): boolean {
    return (
      tournament.status !== TournamentStatus.FINISHED
      && !this.isCanceledTournamentStatus(tournament.status)
    );
  }

  private isCanceledTournamentStatus(status: unknown): boolean {
    const normalized = String(status ?? '').trim().toUpperCase();
    return normalized === TournamentStatus.CANCELED || normalized === 'CANCELLED';
  }

  private isCandidateForVivaCancelSync(
    tournament: CustomTournament,
    windowStart: Date,
    windowEnd: Date
  ): boolean {
    const sourceTournamentId = this.pickString(tournament.sourceTournamentId);
    if (!sourceTournamentId) {
      return false;
    }
    if (this.isCanceledTournamentStatus(tournament.status)) {
      return false;
    }

    const startsAtTs = Date.parse(this.pickString(tournament.startsAt) ?? '');
    if (!Number.isFinite(startsAtTs)) {
      return false;
    }

    return startsAtTs >= windowStart.getTime() && startsAtTs <= windowEnd.getTime();
  }

  private findParticipantByPhone(
    participants: TournamentParticipant[],
    normalizedPhone: string
  ): TournamentParticipant | undefined {
    return participants.find((item) => this.normalizePhone(item.phone) === normalizedPhone);
  }

  private normalizePhone(value: unknown): string | null {
    const text = String(value ?? '').trim();
    if (!text) {
      return null;
    }

    const digits = text.replace(/\D+/g, '');
    if (!digits) {
      return null;
    }
    if (digits.length === 10) {
      return `7${digits}`;
    }
    if (digits.length === 11 && digits.startsWith('8')) {
      return `7${digits.slice(1)}`;
    }
    return digits;
  }

  private maskPhoneForLog(value: unknown): string {
    const normalized = this.normalizePhone(value);
    return normalized ? `phone:***${normalized.slice(-4)}` : 'phone:invalid';
  }

  private summarizeLogError(error: unknown): string {
    return error instanceof Error && error.name ? error.name : 'UnknownError';
  }

  private async enrichTournamentVivaProfiles(
    tournament: CustomTournament
  ): Promise<CustomTournament> {
    const participants = await Promise.all(
      tournament.participants.map((participant) => this.enrichTournamentParticipantWithViva(participant))
    );
    const waitlist = await Promise.all(
      tournament.waitlist.map((participant) => this.enrichTournamentParticipantWithViva(participant))
    );
    const pendingJoinPayments = await Promise.all(
      this.getPendingJoinPayments(tournament).map((payment) =>
        this.enrichPendingJoinPaymentWithViva(payment)
      )
    );

    return {
      ...tournament,
      details: this.mergePendingJoinPaymentsIntoDetails(tournament, pendingJoinPayments),
      trainerAvatarUrl:
        tournament.trainerAvatarUrl
        ?? this.pickNullableString(this.getSourceTournamentSnapshot(tournament).trainerAvatarUrl)
        ?? undefined,
      participants,
      participantsCount: Math.max(
        participants.length,
        Number(tournament.participantsCount || 0) || 0,
        this.pickNumber(this.getSourceTournamentSnapshot(tournament).participantsCount) ?? 0
      ),
      paidParticipantsCount: participants.filter((item) => item.paymentStatus === 'PAID').length,
      waitlist,
      waitlistCount: waitlist.length
    };
  }

  private async enrichTournamentCanonicalLevels(
    tournament: CustomTournament
  ): Promise<CustomTournament> {
    const clean = this.withoutSnapshotLevels(tournament);
    if (!this.playerRatingsService) {
      return clean;
    }
    const [participants, waitlist] = await Promise.all([
      Promise.all(
        clean.participants.map((participant) =>
          this.enrichTournamentParticipantWithCanonicalLevel(participant)
        )
      ),
      Promise.all(
        clean.waitlist.map((participant) =>
          this.enrichTournamentParticipantWithCanonicalLevel(participant)
        )
      )
    ]);

    return {
      ...tournament,
      participants,
      waitlist
    };
  }

  private async enrichTournamentParticipantWithCanonicalLevel(
    participant: TournamentParticipant
  ): Promise<TournamentParticipant> {
    const phone = this.normalizePhone(participant.phone) ?? undefined;
    // Public participant ids for local PadlHub registrations are synthetic
    // (`owner:tournament-owner:...`) and must never be sent to rating identity lookup as Viva client ids.
    const clientId = uuid(participant.id) ? participant.id : undefined;
    if (!this.playerRatingsService || (!phone && !clientId)) {
      return participant;
    }

    try {
      const canonical = await this.playerRatingsService.resolveCanonicalLevelByIdentity({
        ...(clientId ? { clientId } : {}),
        phone: phone ?? ''
      });
      if (!canonical?.levelLabel) {
        return participant;
      }

      return {
        ...participant,
        levelLabel: canonical.levelLabel
      };
    } catch (error) {
      this.logger.warn(
        `Failed to resolve canonical level for tournament participant ${phone ? this.maskPhoneForLog(phone) : clientId || 'unknown'}: ${this.summarizeLogError(error)}`
      );
      return participant;
    }
  }

  private mergePendingJoinPaymentsIntoDetails(
    tournament: CustomTournament,
    pendingJoinPayments: PendingJoinPayment[]
  ): CustomTournament['details'] {
    const details = this.toRecord(tournament.details) ?? {};
    const booking = this.toRecord(details.booking) ?? {};
    if (pendingJoinPayments.length === 0 && !Array.isArray(booking.pendingJoinPayments)) {
      return tournament.details;
    }
    return {
      ...details,
      booking: {
        ...booking,
        pendingJoinPayments
      }
    };
  }

  private async enrichTournamentParticipantWithViva(
    participant: TournamentParticipant
  ): Promise<TournamentParticipant> {
    const normalizedPhone = this.normalizePhone(participant.phone);
    if (!normalizedPhone) {
      return participant;
    }

    const vivaAdminService = this.vivaAdminService;
    const fallbackName = this.resolveTournamentParticipantName(participant.name, normalizedPhone);
    const needsVivaLookup =
      this.isGenericTournamentParticipantName(participant.name)
      || this.isPhoneLikeValue(participant.name)
      || !participant.avatarUrl;

    if (!vivaAdminService || !needsVivaLookup) {
      return {
        ...participant,
        name: fallbackName,
        phone: normalizedPhone
      };
    }

    try {
      const lookup = await vivaAdminService.lookupClientCabinetByPhone(normalizedPhone);
      if (!lookup || lookup.status !== 'FOUND') {
        return {
          ...participant,
          name: fallbackName,
          phone: normalizedPhone
        };
      }

      return {
        ...participant,
        id: participant.id ?? lookup.vivaClientId ?? undefined,
        name: this.resolveTournamentParticipantName(
          lookup.displayName ?? participant.name,
          normalizedPhone
        ),
        phone: normalizedPhone,
        avatarUrl: participant.avatarUrl ?? lookup.avatarUrl ?? undefined
      };
    } catch (error) {
      this.logger.warn(
        `Failed to enrich tournament participant ${this.maskPhoneForLog(normalizedPhone)} from Viva: ${this.summarizeLogError(error)}`
      );
      return {
        ...participant,
        name: fallbackName,
        phone: normalizedPhone
      };
    }
  }

  private async enrichPendingJoinPaymentWithViva(
    payment: PendingJoinPayment
  ): Promise<PendingJoinPayment> {
    const participant = await this.enrichTournamentParticipantWithViva({
      id: payment.transactionId,
      name: payment.name ?? payment.phone,
      phone: payment.phone,
      avatarUrl: payment.avatarUrl,
      levelLabel: payment.levelLabel,
      paymentStatus: 'UNPAID',
      status: 'REGISTERED',
      registeredAt: payment.createdAt,
      notes: payment.notes
    });

    return {
      ...payment,
      phone: this.normalizePhone(payment.phone) ?? payment.phone,
      name: participant.name,
      avatarUrl: participant.avatarUrl,
      levelLabel: participant.levelLabel
    };
  }

  private resolveTournamentParticipantName(value: unknown, phone?: string): string {
    const name = this.pickString(value);
    if (!name || this.isPhoneLikeValue(name) || this.isGenericTournamentParticipantName(name)) {
      return this.buildTournamentParticipantFallbackName(phone);
    }
    return name;
  }

  private buildTournamentParticipantFallbackName(phone?: string): string {
    const digits = String(phone ?? '').replace(/\D+/g, '');
    const suffix = digits.length >= 4 ? digits.slice(-4) : '';
    return suffix ? `Игрок ${suffix}` : 'Игрок';
  }

  private isGenericTournamentParticipantName(value: unknown): boolean {
    return /^игрок$/i.test(String(value ?? '').trim());
  }

  private isPhoneLikeValue(value: unknown): boolean {
    const digits = String(value ?? '').replace(/\D+/g, '');
    return digits.length >= 10;
  }

  private isLevelAllowedByList(levelLabel: string, allowedLevels: string[]): boolean {
    const candidate = this.parseLevelDescriptor(levelLabel);
    if (!candidate) {
      return false;
    }

    return allowedLevels
      .map((item) => this.parseLevelDescriptor(item))
      .filter((item): item is TournamentLevelDescriptor => Boolean(item))
      .some(
        (allowed) =>
          allowed.minScore <= candidate.maxScore && allowed.maxScore >= candidate.minScore
      );
  }

  private parseLevelDescriptor(value: unknown): TournamentLevelDescriptor | null {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase()
      .replace(/,/g, '.')
      .replace(/[·•]/g, ' ')
      .replace(/\s+/g, ' ');
    if (!normalized) {
      return null;
    }

    const directScoreToken = this.normalizeLevelScoreToken(normalized);
    if (directScoreToken) {
      return this.createExactLevelDescriptor(Number(directScoreToken));
    }

    const bases = [...TOURNAMENT_BASE_LEVELS].sort((left, right) => right.length - left.length);
    const base = bases.find((item) => {
      if (normalized === item) {
        return true;
      }
      if (!normalized.startsWith(item)) {
        return false;
      }
      const nextChar = normalized.charAt(item.length);
      return nextChar === ':' || nextChar === '-' || nextChar === ' ' || nextChar === '';
    });
    if (!base) {
      return null;
    }

    const baseIndex = TOURNAMENT_BASE_LEVELS.indexOf(base);
    if (baseIndex < 0) {
      return null;
    }
    const baseRange = this.getLevelBaseRange(base);
    if (!baseRange) {
      return null;
    }

    const remainder = normalized.slice(base.length).replace(/^[:\-\s]+/, '');
    if (!remainder) {
      return {
        token: base,
        base,
        step: null,
        label: base,
        rank: Math.round(baseRange.start * 1000),
        minScore: baseRange.start,
        maxScore: baseRange.end
      };
    }

    const remainderScoreToken = this.normalizeLevelScoreToken(remainder);
    if (remainderScoreToken) {
      const numericScore = Number(remainderScoreToken);
      if (numericScore >= baseRange.start - 0.0001 && numericScore <= baseRange.end + 0.0001) {
        return this.createExactLevelDescriptor(numericScore);
      }
      return null;
    }

    const legacyScore = this.resolveLegacyLevelScore(base, remainder);
    if (legacyScore === null) {
      return null;
    }
    return this.createExactLevelDescriptor(legacyScore);
  }

  private createExactLevelDescriptor(score: number): TournamentLevelDescriptor | null {
    const token = this.normalizeLevelScoreToken(score);
    if (!token) {
      return null;
    }

    const numericScore = Number(token);
    const base = this.resolveLevelBaseByScore(numericScore);
    if (!base) {
      return null;
    }

    const baseRange = this.getLevelBaseRange(base);
    const baseIndex = TOURNAMENT_BASE_LEVELS.indexOf(base);
    if (!baseRange || baseIndex < 0) {
      return null;
    }

    const discreteRank = this.findLevelRankByToken(token);
    return {
      token,
      base,
      step: discreteRank >= 0
        ? Math.round((numericScore - baseRange.start) * TOURNAMENT_LEVEL_DIVISION_COUNT)
        : null,
      label: base,
      rank: Math.round(numericScore * 1000),
      minScore: numericScore,
      maxScore: numericScore
    };
  }

  private getLevelBaseRange(base: string): { start: number; end: number } | null {
    const band = TOURNAMENT_LEVEL_BANDS.find((item) => item.base === base);
    if (!band) {
      return null;
    }
    return {
      start: band.min,
      end: band.max
    };
  }

  private resolveLevelBaseByScore(score: number): (typeof TOURNAMENT_BASE_LEVELS)[number] | null {
    if (!Number.isFinite(score)) {
      return null;
    }

    const matched = TOURNAMENT_LEVEL_BANDS.find((band, index) => {
      if (index === TOURNAMENT_LEVEL_BANDS.length - 1) {
        return score >= band.min - 0.0001;
      }
      return score >= band.min - 0.0001 && score < band.max - 0.0001;
    });
    return matched?.base ?? null;
  }

  private formatLevelScoreToken(value: number): string {
    return Number(value ?? 0)
      .toFixed(3)
      .replace(/0+$/, '')
      .replace(/\.$/, '');
  }

  private normalizeLevelScoreToken(value: unknown): string | null {
    const normalized = String(value ?? '')
      .trim()
      .replace(/,/g, '.');
    if (!normalized) {
      return null;
    }

    const numeric = Number(normalized);
    if (!Number.isFinite(numeric)) {
      return null;
    }
    if (numeric < TOURNAMENT_LEVEL_BANDS[0].min || numeric > TOURNAMENT_LEVEL_BANDS[TOURNAMENT_LEVEL_BANDS.length - 1].max) {
      return null;
    }

    return this.formatLevelScoreToken(numeric);
  }

  private resolveLegacyLevelScore(base: string, value: string): number | null {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ');
    const baseRange = this.getLevelBaseRange(base);
    if (!normalized || !baseRange) {
      return null;
    }

    const matched = TOURNAMENT_LEVEL_LEGACY_ALIASES.find((item) =>
      item.aliases.some((alias) => normalized.includes(alias))
    );
    return matched ? baseRange.start + matched.offset : null;
  }

  private findLevelRankByToken(token: string): number {
    const normalized = this.formatLevelScoreToken(Number(token));
    let rank = 0;
    for (const [bandIndex, band] of TOURNAMENT_LEVEL_BANDS.entries()) {
      for (let step = 0; step <= TOURNAMENT_LEVEL_DIVISION_COUNT; step += 1) {
        if (bandIndex > 0 && step === 0) {
          continue;
        }
        const value = band.min + (band.max - band.min) * (step / TOURNAMENT_LEVEL_DIVISION_COUNT);
        if (this.formatLevelScoreToken(value) === normalized) {
          return rank;
        }
        rank += 1;
      }
    }
    return -1;
  }

  private normalizeLevel(value?: string): string | null {
    return this.parseLevelDescriptor(value)?.token ?? null;
  }

  private normalizeWaitlistReason(
    value: unknown
  ): 'FULL' | 'LEVEL_MISMATCH' | 'MANUAL' | null {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (normalized === 'FULL' || normalized === 'LEVEL_MISMATCH' || normalized === 'MANUAL') {
      return normalized;
    }
    return null;
  }

  private pickNullableString(value: unknown): string | null | undefined {
    if (value === null) {
      return null;
    }
    return this.pickString(value);
  }

  private pickString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private normalizeBaseUrl(value?: string): string | undefined {
    const normalized = this.pickString(value);
    return normalized ? normalized.replace(/\/+$/, '') : undefined;
  }

  private readPositiveNumberEnv(name: string, fallback: number): number {
    const raw = Number(process.env[name] ?? '');
    if (!Number.isFinite(raw) || raw <= 0) {
      return fallback;
    }
    return Math.floor(raw);
  }

  private buildAbortSignal(timeoutMs: number): AbortSignal | undefined {
    const abortSignalTimeout = (AbortSignal as typeof AbortSignal & {
      timeout?: (delay: number) => AbortSignal;
    }).timeout;

    return typeof abortSignalTimeout === 'function'
      ? abortSignalTimeout(timeoutMs)
      : undefined;
  }

  private buildPublicDirectoryCacheKey(input: {
    limit: number;
    stationIds: string[];
    includePast: boolean;
    forwardDays: number;
    date?: string;
  }): string {
    return JSON.stringify({
      limit: input.limit,
      stationIds: [...input.stationIds].sort(),
      includePast: input.includePast,
      forwardDays: input.forwardDays,
      date: input.date ?? null
    });
  }

  private getCachedPublicDirectory(
    cacheKey: string
  ): TournamentPublicDirectoryResponse | undefined {
    if (this.publicDirectoryCacheTtlMs <= 0) {
      return undefined;
    }
    const cached = this.publicDirectoryCache.get(cacheKey);
    if (!cached) {
      return undefined;
    }
    if (cached.expiresAt <= Date.now()) {
      this.publicDirectoryCache.delete(cacheKey);
      return undefined;
    }
    return cached.payload;
  }

  private setCachedPublicDirectory(
    cacheKey: string,
    payload: TournamentPublicDirectoryResponse
  ): void {
    if (this.publicDirectoryCacheTtlMs <= 0) {
      return;
    }
    this.publicDirectoryCache.set(cacheKey, {
      payload,
      expiresAt: Date.now() + this.publicDirectoryCacheTtlMs
    });
  }

  invalidatePaidTournamentRoster(exerciseId: string): void {
    this.vivaMechanicsRosterCache.delete(exerciseId);
    this.publicDirectoryInFlight.clear();
    this.invalidatePublicDirectoryCache();
  }

  private invalidatePublicDirectoryCache(): void {
    this.publicDirectoryCache.clear();
  }

  private normalizeFilterValues(values?: string[]): string[] {
    if (!Array.isArray(values)) {
      return [];
    }

    return Array.from(
      new Set(
        values
          .map((value) => this.normalizeFilterValue(value))
          .filter((value): value is string => Boolean(value))
      )
    );
  }

  private normalizeFilterValue(value: unknown): string | null {
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    return normalized || null;
  }

  private normalizePublicLimit(limit?: number): number {
    const numericLimit = Number(limit);
    if (!Number.isFinite(numericLimit) || numericLimit <= 0) {
      return PUBLIC_TOURNAMENTS_LIMIT_DEFAULT;
    }

    return Math.min(
      PUBLIC_TOURNAMENTS_LIMIT_MAX,
      Math.max(1, Math.floor(numericLimit))
    );
  }

  private normalizePublicForwardDays(forwardDays?: number): number {
    const numericForwardDays = Number(forwardDays);
    if (!Number.isFinite(numericForwardDays) || numericForwardDays <= 0) {
      return PUBLIC_TOURNAMENTS_FORWARD_DAYS;
    }

    return Math.min(120, Math.max(1, Math.floor(numericForwardDays)));
  }

  private normalizeVivaCancelSyncForwardDays(forwardDays?: number): number {
    const numericForwardDays = Number(forwardDays);
    if (!Number.isFinite(numericForwardDays) || numericForwardDays <= 0) {
      return 3;
    }
    return Math.min(14, Math.max(1, Math.floor(numericForwardDays)));
  }

  private normalizePublicDate(value?: string): string | undefined {
    const text = this.pickString(value);
    if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      return undefined;
    }
    return text;
  }

  private requireManualTournamentRefreshDate(value: unknown): string {
    const text = this.pickString(value);
    if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      throw new BadRequestException('date must use YYYY-MM-DD format');
    }
    const parsed = new Date(`${text}T00:00:00.000Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
      throw new BadRequestException('date must be a valid calendar date');
    }

    const today = new Date();
    const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    const requestedUtc = parsed.getTime();
    const distanceDays = Math.abs(Math.round((requestedUtc - todayUtc) / 86_400_000));
    if (distanceDays > 366) {
      throw new BadRequestException('date is outside the allowed refresh window');
    }
    return text;
  }

  private requireManualTournamentRefreshRange(
    inputFrom: unknown,
    inputTo: unknown
  ): { from: string; to: string } {
    const from = this.requireManualTournamentRefreshDate(inputFrom);
    const to = this.requireManualTournamentRefreshDate(inputTo);
    if (from > to) {
      throw new BadRequestException('from must be on or before to');
    }
    const fromUtc = Date.parse(`${from}T00:00:00.000Z`);
    const toUtc = Date.parse(`${to}T00:00:00.000Z`);
    const rangeDays = Math.round((toUtc - fromUtc) / 86_400_000) + 1;
    if (rangeDays > VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS) {
      throw new BadRequestException(
        `date range cannot exceed ${VIVA_TOURNAMENT_SNAPSHOT_MANUAL_RANGE_MAX_DAYS} days`
      );
    }
    return { from, to };
  }

  private assertGlobalTournamentRefreshAccess(user?: RequestUser): void {
    if (
      !user
      || !hasAdminPermission(user.permissions, 'tournaments:write')
      || getStationScopeForPermission(user, 'tournaments:write') !== null
    ) {
      throw new ForbiddenException({
        code: 'TOURNAMENT_VIVA_REFRESH_GLOBAL_SCOPE_REQUIRED',
        message: 'Viva tournament refresh requires global tournament write scope'
      });
    }
  }

  private normalizeTournamentListDateTime(value?: string): string | undefined {
    const text = this.pickString(value);
    if (!text) {
      return undefined;
    }
    const dateOnly = this.normalizePublicDate(text);
    if (dateOnly) {
      return dateOnly;
    }
    const parsed = Date.parse(text);
    if (!Number.isFinite(parsed)) {
      return undefined;
    }
    return new Date(parsed).toISOString();
  }

  private parseTournamentListBoundary(
    value: string | undefined,
    mode: 'start' | 'end'
  ): number | undefined {
    const text = this.pickString(value);
    if (!text) {
      return undefined;
    }
    const dateOnly = this.normalizePublicDate(text);
    if (dateOnly) {
      const parsed = Date.parse(
        `${dateOnly}${mode === 'start' ? 'T00:00:00' : 'T23:59:59.999'}`
      );
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private formatPublicDateKey(date: Date): string {
    return [
      String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0')
    ].join('-');
  }

  private pickNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.trunc(value);
    }

    const normalized = this.pickString(value);
    if (!normalized) {
      return undefined;
    }

    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
  }

  private parseMoneyAmount(value: unknown, round = true): number | undefined {
    const normalized = this.pickString(value);
    if (!normalized) {
      return undefined;
    }

    const digits = normalized.replace(/[^\d.,]+/g, '').replace(',', '.');
    const parsed = Number(digits);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return undefined;
    }
    return round ? Math.round(parsed) : parsed;
  }

  private formatMoneyAmount(value: number): string {
    const normalized = Math.max(0, Math.round(value));
    return `${new Intl.NumberFormat('ru-RU').format(normalized).replace(/\u00a0/g, ' ')} ₽`;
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

  private pickStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }
    const items = value
      .map((item) => this.pickString(item))
      .filter((item): item is string => Boolean(item));
    return items.length > 0 ? items : undefined;
  }

  private toRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }

  private normalizeGender(value: unknown): TournamentGender | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (normalized === 'MALE' || normalized === 'FEMALE' || normalized === 'MIXED') {
      return normalized as TournamentGender;
    }
    return undefined;
  }
}
