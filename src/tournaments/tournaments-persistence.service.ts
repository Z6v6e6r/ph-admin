import { FprAdmission, FprEvent, FprException, FprOperationIdentity, FprRebookProof, FprRebookSource, FprRequest, FPR_WITHDRAWN_BEFORE_DISPATCH, fprDigest, fprEventDigest, fprOperationKey, fprRequestDigest, isFprWithdrawnBeforeDispatch } from './residency-fpr-v5';
import { FPR_CUP_REGISTRATION_PATHS } from './residency-fpr-v5';
import type { ResidencyEntryDocument } from './residency-included-entry';
import type { Residency7291Attempt } from './residency-7291-checkout';
import type { ServerBookingDispatchClaim, TournamentServerBookingAttempt, TournamentServerBookingState } from './tournament-server-booking';
import { readJoinTransition, readOrganizerTransition } from './tournament-chat-read.contract';
import { ORGANIZER_CAS_BUDGET_MS, OrganizerState } from './tournament-organizer.contract';
import { publicTournamentId, LocalOperation } from './tournament-local-operation.contract';
import { TournamentAdmissionRule } from './tournaments.types';
import {
  LEVEL_TOLERANCE_NEW_TOURNAMENT_DEFAULT,
  describeTournamentLevelRule,
  formatTournamentLevelRange,
  normalizeLevelToleranceInput,
  readStoredLevelTolerance
} from './tournament-level-admission';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Injectable,
  InternalServerErrorException,
  Logger,
  OnModuleDestroy
} from '@nestjs/common';
import { ClientSession, Collection, Db, Document, Filter, MongoClient, ObjectId, OptionalId } from 'mongodb';
import {
  ensureMongoIndex,
  isMongoIndexReadinessError
} from '../common/mongo-index.guard';
import {
  AmericanoGeneratorConfig,
  AmericanoHistoricalMatch,
  AmericanoHistoricalRound,
  AmericanoPenaltyWeights
} from './americano-schedule.types';
import {
  CustomTournament,
  Tournament,
  TournamentActor,
  TournamentChangeLogEntry,
  TournamentChangeLogField,
  TournamentGender,
  TournamentMechanics,
  TournamentParticipant,
  TournamentPaymentStatus,
  TournamentPricePopover,
  TournamentPricingSnapshotStatus,
  TournamentSkin,
  TournamentStatus,
  TournamentStatusAudit,
  TournamentStatusAuditEntry,
  TournamentSummerSubscriptionOffer
} from './tournaments.types';
import type { VivaTournamentMechanicsRoster } from './tournaments.types';

type MongoCustomTournamentDocument = Document & {
  _id?: unknown;
};

const SERVER_BOOKING_DISPATCH_STATES: TournamentServerBookingState[] = [
  'BOOKING', 'BOOKING_UNKNOWN', 'BOOKED', 'PAYMENT_CREATING', 'PAYMENT_UNKNOWN',
  'PAYMENT_PENDING', 'CONFIRMED', 'FAILED'
];

function dispatchReadOptions(session?: ClientSession) {
  return { session, projection: { _id: 1 }, maxTimeMS: 3000, ...(session?.inTransaction() ? {} : {
    readPreference: 'primary' as const, readConcern: { level: 'majority' as const }
  }) };
}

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

const MAX_TOURNAMENT_CHANGE_LOG_ENTRIES = 40;

const CHECKOUT_EXERCISE_PATHS = [
  'exerciseId', 'sourceTournamentId',
  'details.booking.vivaExerciseId', 'details.booking.exerciseId', 'details.booking.viva.exerciseId',
  'details.joinFlow.vivaExerciseId', 'details.joinFlow.exerciseId', 'details.joinFlow.viva.exerciseId',
  'details.sourceTournamentSnapshot.exerciseId', 'details.sourceTournamentSnapshot.id',
  'sourceTournamentSnapshot.exerciseId', 'sourceTournamentSnapshot.id'
];
const CHECKOUT_MAPPING_PATHS = [
  ...CHECKOUT_EXERCISE_PATHS, 'studioId', 'details.sourceTournamentSnapshot.studioId',
  'sourceTournamentSnapshot.studioId',
  ...['booking', 'joinFlow'].flatMap(group =>
    ['vivaStudioId', 'studioId', 'viva.studioId', 'vivaWidgetId', 'widgetId', 'viva.widgetId']
      .map(field => `details.${group}.${field}`))
];
const CHECKOUT_MAPPING_CONTAINERS = [
  'details', 'details.booking', 'details.booking.viva', 'details.joinFlow', 'details.joinFlow.viva',
  'details.sourceTournamentSnapshot', 'sourceTournamentSnapshot'
];

export interface VivaTennisCheckoutAttempt {
  _id: string;
  operationId: string;
  requestKey: string;
  clientId: string;
  exerciseId: string;
  studioId: string;
  widgetId: string;
  createdAt: Date;
  providerTransactionId?: string;
}

export interface CreateCustomTournamentMutation {
  sourceTournamentId?: string;
  sourceTournamentSnapshot?: Record<string, unknown>;
  exerciseId?: string | null;
  name: string;
  status?: TournamentStatus;
  statusReason?: string;
  statusSource?: string;
  autoStatusChange?: boolean;
  startsAt?: string;
  endsAt?: string;
  tournamentType: string;
  isPublic?: boolean;
  accessLevels: string[];
  /** Absent on create means the new-tournament default (0.2); 0 is preserved. */
  levelTolerance?: number;
  gender: TournamentGender;
  maxPlayers: number;
  participants: TournamentParticipant[];
  waitlist: TournamentParticipant[];
  allowedManagerPhones: string[];
  publicationCommunityIds?: string[];
  slug?: string;
  studioId?: string;
  studioName?: string;
  courtName?: string;
  locationName?: string;
  trainerId?: string;
  trainerName?: string;
  trainerAvatarUrl?: string | null;
  exerciseTypeId?: string;
  pricePopover?: TournamentPricePopover | null;
  hasFriendlySubscriptionTag?: boolean;
  summerSubscriptionOffer?: TournamentSummerSubscriptionOffer | null;
  pricingSnapshotStatus?: TournamentPricingSnapshotStatus;
  pricingSnapshotUpdatedAt?: string | null;
  pricingSnapshotVersion?: number | null;
  skin?: TournamentSkin;
  mechanics?: unknown;
  details?: Record<string, unknown>;
  actor?: TournamentActor;
}

export interface UpdateCustomTournamentMutation {
  exerciseId?: string | null;
  name?: string;
  status?: TournamentStatus;
  statusReason?: string;
  statusSource?: string;
  autoStatusChange?: boolean;
  startsAt?: string;
  endsAt?: string;
  tournamentType?: string;
  isPublic?: boolean;
  accessLevels?: string[];
  levelTolerance?: number;
  gender?: TournamentGender;
  maxPlayers?: number;
  participants?: TournamentParticipant[];
  waitlist?: TournamentParticipant[];
  allowedManagerPhones?: string[];
  publicationCommunityIds?: string[];
  slug?: string;
  studioId?: string;
  studioName?: string;
  courtName?: string;
  locationName?: string;
  trainerId?: string;
  trainerName?: string;
  trainerAvatarUrl?: string | null;
  exerciseTypeId?: string;
  pricePopover?: TournamentPricePopover | null;
  hasFriendlySubscriptionTag?: boolean;
  summerSubscriptionOffer?: TournamentSummerSubscriptionOffer | null;
  pricingSnapshotStatus?: TournamentPricingSnapshotStatus;
  pricingSnapshotUpdatedAt?: string | null;
  pricingSnapshotVersion?: number | null;
  skin?: TournamentSkin;
  mechanics?: unknown;
  details?: Record<string, unknown>;
  actor?: TournamentActor;
}

@Injectable()
export class TournamentsPersistenceService implements OnModuleDestroy {
  private readonly logger = new Logger(TournamentsPersistenceService.name);
  private readonly mongoUri =
    this.readEnv('TOURNAMENTS_MONGODB_URI') ?? this.readEnv('MONGODB_URI');
  private readonly mongoDbName =
    this.readEnv('TOURNAMENTS_MONGODB_DB') ?? this.readEnv('MONGODB_DB') ?? 'tournaments';
  private readonly collectionName =
    this.readEnv('TOURNAMENTS_MONGODB_COLLECTION') ?? 'custom_tournaments';
  private readonly publicBaseUrl =
    this.readEnv('TOURNAMENTS_PUBLIC_CARD_BASE_URL')
    ?? this.readEnv('TOURNAMENTS_PUBLIC_BASE_URL')
    ?? 'https://padlhub.ru/tournaments';
  private client?: MongoClient;
  private db?: Db;
  private connectionPromise?: Promise<Db>;
  private indexesEnsured = false;

  isEnabled(): boolean {
    return Boolean(this.mongoUri);
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) {
      return;
    }
    await this.client.close().catch(() => undefined);
    this.client = undefined;
    this.db = undefined;
    this.connectionPromise = undefined;
    this.indexesEnsured = false;
  }

  /** Complete bounded raw mapping/rule read; no normalization may hide a corrupt row. */
  async readOwnerPreparationCustomRecords(): Promise<Record<string, unknown>[]> {
    return this.readMappingRecords({}, false);
  }

  // Include all aliases and archived links, even outside the requested date. Filtering on
  // date or visibility first would silently hide a conflicting or rescheduled record.
  async readOrganizerDisplayLinks(keys: string[]): Promise<Record<string, unknown>[]> {
    if (!Array.isArray(keys) || !keys.length || keys.length > 1000
      || keys.some(k => typeof k !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(k))) {
      throw new InternalServerErrorException('Invalid display identity set');
    }
    const fields = ['id', ...CHECKOUT_EXERCISE_PATHS];
    // Legacy reads trim string ids. Include a noncanonical match so validation can
    // reject it instead of treating a hidden linked tournament as absent.
    // Match ECMAScript String.trim(), including the byte order mark.
    const chars = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007'
      + '\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    const normalized = fields.map(field => ({
      $cond: [
        { $eq: [{ $type: '$' + field }, 'string'] },
        { $trim: { input: '$' + field, chars } }, null
      ]
    }));
    const ids = keys.filter(k => /^[a-f0-9]{24}$/i.test(k)).map(k => new ObjectId(k));
    return this.readMappingRecords({ $or: [
      ...fields.map(field => ({ [field]: { $in: keys } })), { _id: { $in: ids } },
      { $expr: { $gt: [{ $size: { $setIntersection: [normalized, { $literal: keys }] } }, 0] } }
    ] }, true);
  }

  private async readMappingRecords(filter: Filter<MongoCustomTournamentDocument>, includeStation: boolean) {
    const collection = await this.collection(false);
    const rows = await collection.find(filter, {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000,
      projection: {
        _id: 1, id: 1, sourceTournamentId: 1, exerciseId: 1, archived: 1,
        ...(includeStation ? {
          studioId: 1, 'sourceTournamentSnapshot.id': 1, 'sourceTournamentSnapshot.exerciseId': 1,
          'sourceTournamentSnapshot.studioId': 1, 'details.sourceTournamentSnapshot.id': 1,
          'details.sourceTournamentSnapshot.exerciseId': 1, 'details.sourceTournamentSnapshot.studioId': 1
        } : {}),
        name: 1, status: 1, startsAt: 1, endsAt: 1, updatedAt: 1,
        isPublic: 1, accessLevels: 1, gender: 1, maxPlayers: 1,
        tournamentType: 1, exerciseTypeId: 1,
        'details.booking.vivaExerciseId': 1, 'details.booking.exerciseId': 1,
        'details.booking.viva.exerciseId': 1,
        'details.joinFlow.vivaExerciseId': 1, 'details.joinFlow.exerciseId': 1,
        'details.joinFlow.viva.exerciseId': 1,
        // Dotted inclusion can erase a corrupt scalar parent. Read its type without its payload.
        ownerPreparationMappingTypes: {
          details: { $type: '$details' },
          booking: { $type: '$details.booking' },
          bookingViva: { $type: '$details.booking.viva' },
          joinFlow: { $type: '$details.joinFlow' },
          joinFlowViva: { $type: '$details.joinFlow.viva' }
        }
      }
    }).limit(501).toArray();
    return rows.map((row) => ({
      ...row,
      id: row.id ?? (row._id instanceof ObjectId ? row._id.toHexString() : undefined)
    }));
  }

  async listCustomTournaments(): Promise<CustomTournament[]> {
    const collection = await this.collection();
    const documents = (await collection
      .find({ archived: { $ne: true } })
      .sort({ startsAt: 1, updatedAt: -1, _id: -1 })
      .toArray()) as MongoCustomTournamentDocument[];

    return documents
      .map((document) => this.toCustomTournament(document))
      .filter((item): item is CustomTournament => Boolean(item));
  }

  async findCustomTournamentById(id: string): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const document = (await collection.findOne(this.buildIdFilter(id))) as MongoCustomTournamentDocument | null;
    return document ? this.toCustomTournament(document) : null;
  }

  async findCustomTournamentBySlug(slug: string): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const document = (await collection.findOne({
      slug: this.slugify(slug)
    } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
    return document ? this.toCustomTournament(document) : null;
  }

  async findCustomTournamentBySourceTournamentId(
    sourceTournamentId: string
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const document = (await collection.findOne({
      sourceTournamentId: String(sourceTournamentId || '').trim()
    } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
    return document ? this.toCustomTournament(document) : null;
  }

  async findCustomTournamentByExerciseId(exerciseId: string): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const document = (await collection.findOne({
      exerciseId: String(exerciseId || '').trim()
    } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
    return document ? this.toCustomTournament(document) : null;
  }

  async findCheckoutTournamentByExerciseId(exerciseId: string, archivedOnly = false) {
    const collection = await this.collection(false);
    const documents = await collection.find({
      archived: archivedOnly ? true : { $ne: true },
      $or: CHECKOUT_EXERCISE_PATHS.map(path => ({ [path]: exerciseId }))
    }, { readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 5000 })
      .limit(2).toArray();
    if (documents.length > 1) throw new ConflictException({ code: 'TOURNAMENT_TARGET_AMBIGUOUS' });
    const document = documents[0];
    if (!document) return null;
    const readPath = (path: string) =>
      path.split('.').reduce<unknown>((parent, segment) => this.toRecord(parent)?.[segment], document);
    const unchanged = (path: string): Document => {
      const value = readPath(path);
      return value === undefined ? { $eq: [{ $type: `$${path}` }, 'missing'] }
        : { $eq: [`$${path}`, { $literal: value }] };
    };
    const mappingChecks = CHECKOUT_MAPPING_PATHS.map(unchanged);
    const fprRegistration = { startsAt: readPath('startsAt'),
      deadlines: FPR_CUP_REGISTRATION_PATHS.map(readPath),
      checks: ['startsAt', ...FPR_CUP_REGISTRATION_PATHS].map(unchanged) };
    for (const path of CHECKOUT_MAPPING_CONTAINERS) {
      // The presence of a booking object controls priority over legacy joinFlow.
      mappingChecks.push({ $eq: [{ $eq: [{ $type: `$${path}` }, 'object'] }, Boolean(this.toRecord(readPath(path)))] });
    }
    const tournament = this.toCustomTournament(document);
    const rosterAccessChecks = [
      'allowedManagerPhones', 'isPublic', 'trainerId',
      'details.sourceTournamentSnapshot.trainerId', 'sourceTournamentSnapshot.trainerId',
      'details.sourceTournamentSnapshot.source', 'sourceTournamentSnapshot.source'
    ].map(field => {
      const value = readPath(field);
      return value === undefined ? { $eq: [{ $type: `$${field}` }, 'missing'] }
        : { $eq: [`$${field}`, { $literal: value }] };
    });
    return tournament ? { tournament, mappingChecks, rosterAccessChecks, fprRegistration } : null;
  }

  async readVivaMechanicsRoster(id: string, exerciseId: string): Promise<VivaTournamentMechanicsRoster | null> {
    const collection = await this.collection(false);
    const row = await collection.findOne({
      ...this.buildIdFilter(id),
      archived: { $ne: true },
      'vivaMechanicsRoster.exerciseId': exerciseId
    }, { projection: { vivaMechanicsRoster: 1 }, maxTimeMS: 5000 });
    return row?.vivaMechanicsRoster ?? null;
  }

  async saveVivaMechanicsRoster(
    id: string,
    mappingChecks: Document[],
    roster: VivaTournamentMechanicsRoster
  ): Promise<boolean> {
    const collection = await this.collection(false);
    const result = await collection.updateOne({
      archived: { $ne: true },
      $expr: { $and: mappingChecks },
      $and: [
        this.buildIdFilter(id),
        { $or: [
          { 'vivaMechanicsRoster.exerciseId': { $ne: roster.exerciseId } },
          { 'vivaMechanicsRoster.fetchedAt': { $lte: roster.fetchedAt } }
        ] }
      ]
    }, { $set: { vivaMechanicsRoster: roster } });
    return result.acknowledged && result.matchedCount === 1;
  }

  async createCustomTournament(
    mutation: CreateCustomTournamentMutation
  ): Promise<CustomTournament> {
    const collection = await this.collection();
    const sourceTournamentId = this.pickString(mutation.sourceTournamentId);
    if (sourceTournamentId) {
      const existing = (await collection.findOne({
        sourceTournamentId
      } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
      if (existing) {
        const existingTournament = this.toCustomTournament(existing);
        if (existingTournament) {
          return existingTournament;
        }
        return this.restoreExistingTournamentDocument(collection, existing, mutation);
      }
    }

    const payload = await this.buildCreateDocument(mutation);
    try {
      await collection.insertOne(payload as OptionalId<MongoCustomTournamentDocument>);
    } catch (error) {
      const recovered = await this.recoverCustomTournamentCreateConflict(
        collection,
        mutation,
        error
      );
      if (recovered) {
        return recovered;
      }
      throw error;
    }
    const created = this.toCustomTournament(payload);
    if (!created) {
      throw new InternalServerErrorException('Failed to create custom tournament');
    }
    return created;
  }

  async updateCustomTournament(
    id: string,
    mutation: UpdateCustomTournamentMutation,
    admissionPreimage?: CustomTournament
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const existing = (await collection.findOne(this.buildIdFilter(id))) as MongoCustomTournamentDocument | null;
    if (!existing) {
      return null;
    }

    if (admissionPreimage) {
      const observed = this.toCustomTournament(existing);
      const keys = ['updatedAt', 'accessLevels', 'levelTolerance', 'participants', 'waitlist', 'maxPlayers', 'details'] as const;
      if (!observed || keys.some(key => JSON.stringify(observed[key]) !== JSON.stringify(admissionPreimage[key]))) {
        throw new ConflictException({ code: 'TOURNAMENT_RULE_CHANGED' });
      }
    }
    const now = new Date().toISOString();
    const setPayload: Record<string, unknown> = {
      updatedAt: now
    };

    if (mutation.exerciseId !== undefined) {
      setPayload.exerciseId = this.pickString(mutation.exerciseId) ?? null;
    }
    if (mutation.name !== undefined) {
      setPayload.name = this.pickString(mutation.name) ?? null;
    }
    if (mutation.status !== undefined) {
      setPayload.status = mutation.status;
    }
    if (mutation.startsAt !== undefined) {
      setPayload.startsAt = this.pickString(mutation.startsAt) ?? null;
    }
    if (mutation.endsAt !== undefined) {
      setPayload.endsAt = this.pickString(mutation.endsAt) ?? null;
    }
    if (mutation.tournamentType !== undefined) {
      setPayload.tournamentType = this.pickString(mutation.tournamentType) ?? null;
    }
    if (mutation.isPublic !== undefined) {
      setPayload.isPublic = this.normalizeIsPublic(mutation.isPublic);
    }
    if (mutation.accessLevels !== undefined) {
      setPayload.accessLevels = this.normalizeLevels(mutation.accessLevels);
    }
    if (mutation.levelTolerance !== undefined) {
      setPayload.levelTolerance = this.validateLevelTolerance(mutation.levelTolerance);
    }
    if (mutation.gender !== undefined) {
      setPayload.gender = this.normalizeGender(mutation.gender);
    }
    if (mutation.maxPlayers !== undefined) {
      setPayload.maxPlayers = this.pickPositiveInteger(mutation.maxPlayers) ?? 8;
    }
    if (mutation.participants !== undefined) {
      setPayload.participants = this.normalizeParticipants(mutation.participants, 'REGISTERED');
    }
    if (mutation.waitlist !== undefined) {
      setPayload.waitlist = this.normalizeParticipants(mutation.waitlist, 'WAITLIST');
    }
    if (mutation.allowedManagerPhones !== undefined) {
      setPayload.allowedManagerPhones = this.normalizePhoneList(mutation.allowedManagerPhones);
    }
    if (mutation.publicationCommunityIds !== undefined) {
      setPayload.publicationCommunityIds = this.normalizeCommunityIds(
        mutation.publicationCommunityIds
      );
    }
    if (mutation.slug !== undefined) {
      setPayload.slug = await this.ensureUniqueSlug(mutation.slug, id);
    }
    if (mutation.studioId !== undefined) {
      setPayload.studioId = this.pickString(mutation.studioId) ?? null;
    }
    if (mutation.studioName !== undefined) {
      setPayload.studioName = this.pickString(mutation.studioName) ?? null;
    }
    if (mutation.courtName !== undefined) {
      setPayload.courtName = this.pickString(mutation.courtName) ?? null;
    }
    if (mutation.locationName !== undefined) {
      setPayload.locationName = this.pickString(mutation.locationName) ?? null;
    }
    if (mutation.trainerId !== undefined) {
      setPayload.trainerId = this.pickString(mutation.trainerId) ?? null;
    }
    if (mutation.trainerName !== undefined) {
      setPayload.trainerName = this.pickString(mutation.trainerName) ?? null;
    }
    if (mutation.trainerAvatarUrl !== undefined) {
      setPayload.trainerAvatarUrl = this.pickNullableString(mutation.trainerAvatarUrl) ?? null;
    }
    if (mutation.exerciseTypeId !== undefined) {
      setPayload.exerciseTypeId = this.pickString(mutation.exerciseTypeId) ?? null;
    }
    if (mutation.pricePopover !== undefined) {
      setPayload.pricePopover = this.normalizePricePopover(mutation.pricePopover);
    }
    if (mutation.hasFriendlySubscriptionTag !== undefined) {
      setPayload.hasFriendlySubscriptionTag = mutation.hasFriendlySubscriptionTag === true;
    }
    if (mutation.summerSubscriptionOffer !== undefined) {
      setPayload.summerSubscriptionOffer = this.normalizeSummerSubscriptionOffer(
        mutation.summerSubscriptionOffer
      );
    }
    if (mutation.pricingSnapshotStatus !== undefined) {
      setPayload.pricingSnapshotStatus =
        this.normalizePricingSnapshotStatus(mutation.pricingSnapshotStatus) ?? null;
    }
    if (mutation.pricingSnapshotUpdatedAt !== undefined) {
      setPayload.pricingSnapshotUpdatedAt =
        this.pickString(mutation.pricingSnapshotUpdatedAt) ?? null;
    }
    if (mutation.pricingSnapshotVersion !== undefined) {
      setPayload.pricingSnapshotVersion =
        this.pickPositiveInteger(mutation.pricingSnapshotVersion) ?? null;
    }
    if (mutation.skin !== undefined) {
      setPayload.skin = this.normalizeSkin(mutation.skin);
    }
    if (mutation.mechanics !== undefined) {
      setPayload.mechanics = this.normalizeMechanics(mutation.mechanics);
    }
    const mutationDetails = mutation.details !== undefined
      ? this.toRecord(mutation.details)
      : undefined;
    const statusReason = this.pickString(mutation.statusReason) ?? undefined;
    const statusSource = this.pickString(mutation.statusSource) ?? undefined;
    const autoStatusChange = mutation.autoStatusChange === true;
    const beforeStartsAt = this.pickString(existing.startsAt) ?? undefined;
    const beforeEndsAt = this.pickString(existing.endsAt) ?? undefined;
    const beforeStatus = this.normalizeStatus(
      this.pickString(existing.status) ?? undefined,
      beforeStartsAt,
      beforeEndsAt
    );
    const afterStatus = mutation.status ?? beforeStatus;
    const hasStatusTransition = mutation.status !== undefined && mutation.status !== beforeStatus;
    const shouldTrackStatusAudit = hasStatusTransition || Boolean(statusReason);
    let nextDetails: Record<string, unknown> | null | undefined =
      mutation.details !== undefined ? (mutationDetails ?? null) : undefined;
    const existingDetails = this.toRecord(existing.details);

    if (shouldTrackStatusAudit) {
      const detailsBase =
        nextDetails === null
          ? {}
          : nextDetails && typeof nextDetails === 'object'
          ? { ...nextDetails }
          : existingDetails
            ? { ...existingDetails }
            : {};
      const statusAudit = this.buildStatusAuditTrail({
        previous: this.normalizeStatusAudit(detailsBase.statusAudit),
        at: now,
        fromStatus: hasStatusTransition ? beforeStatus : undefined,
        toStatus: afterStatus,
        reason: statusReason,
        actor: this.normalizeActor(mutation.actor),
        source: statusSource,
        auto: autoStatusChange
      });
      detailsBase.statusAudit = statusAudit;
      nextDetails = detailsBase;
    }

    if (nextDetails !== undefined) {
      const currentBooking = this.toRecord(existingDetails?.booking);
      const pending = currentBooking?.pendingJoinPayments;
      if (Array.isArray(pending) && pending.length > 0) {
        // Admin mapping edits cannot replace the checkout journal or its phase markers.
        nextDetails = { ...nextDetails, booking: {
          ...this.toRecord(nextDetails?.booking), pendingJoinPayments: pending
        } };
      }
      setPayload.details = nextDetails;
    }

    const actor = this.toActorRecord(mutation.actor, now)
      ?? (
        shouldTrackStatusAudit
          ? this.toActorRecord(
            {
              id: 'system:status-audit',
              name: 'System status audit'
            },
            now
          )
          : undefined
      );
    const nextDocument: MongoCustomTournamentDocument = {
      ...existing,
      ...setPayload
    };
    if (actor) {
      setPayload.updatedBy = actor;
      nextDocument.updatedBy = actor;
      const changeLogEntry = this.buildUpdateChangeLogEntry(
        id,
        now,
        actor,
        existing,
        nextDocument
      );
      if (changeLogEntry) {
        const currentChangeLog = this.normalizeChangeLog(existing.changeLog);
        setPayload.changeLog = [changeLogEntry, ...currentChangeLog].slice(
          0,
          MAX_TOURNAMENT_CHANGE_LOG_ENTRIES
        );
        nextDocument.changeLog = setPayload.changeLog;
      }
    }

    const organizerAdopted = Object.prototype.hasOwnProperty.call(existing, 'tournamentOrganizerV1')
      || (Object.prototype.hasOwnProperty.call(existing, 'tournamentChatV1') || Object.prototype.hasOwnProperty.call(existing, 'tournamentChatReadV1'));
    const changed = await collection.updateOne({ ...this.buildIdFilter(id), localParticipationOperations: { $exists: false },
      ...(organizerAdopted || admissionPreimage ? {} : {
        tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false }
      }),
      ...(organizerAdopted || admissionPreimage || nextDetails !== undefined
        ? { $expr: { $eq: ['$$ROOT', { $literal: existing }] } } : {})
    }, { $set: setPayload });
    if (changed.matchedCount !== 1) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_OWNER_REQUIRED' });
    return this.toCustomTournament(nextDocument);
  }

  /** Staff target lookup is read-only; organizer state is never projected into public tournaments. */
  async readOrganizerTarget(id: string): Promise<Record<string, any> | null> {
    const collection = await this.collection(false);
    const rows = await collection.find(this.buildIdFilter(id), {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000
    }).limit(2).toArray();
    if (rows.length > 1) throw new ServiceUnavailableException({ code: 'TOURNAMENT_ORGANIZER_TARGET_AMBIGUOUS' });
    return rows[0] ?? null;
  }

  async commitOrganizerAssignment(before: Record<string, any>, state: OrganizerState,
    lookupExpiresAt: string | null): Promise<Record<string, any> | null> {
    const readNext = readOrganizerTransition(before, state);
    const collection = await this.collection(false);
    return collection.findOneAndUpdate({ _id: before._id,
      $expr: { $and: [{ $eq: ['$$ROOT', { $literal: before }] },
        ...(lookupExpiresAt ? [{ $lt: ['$$NOW', new Date(Date.parse(lookupExpiresAt) - ORGANIZER_CAS_BUDGET_MS)] }] : [])] }
    }, { $set: { tournamentOrganizerV1: state, ...(readNext ? { tournamentChatReadV1: readNext } : {}) } }, {
      returnDocument: 'after', maxTimeMS: ORGANIZER_CAS_BUDGET_MS, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 }
    });
  }

  /** Server-owned booking attempts (disabled by default); `_id` uniqueness is the concurrency boundary. */
  async serverBookingAttemptsCollection() {
    await this.collection(false);
    return this.requireDb().collection<TournamentServerBookingAttempt>('tournament_server_booking_attempts_v1');
  }

  async claimServerBookingDispatch(attempt: TournamentServerBookingAttempt, expectedRevision: number): Promise<ServerBookingDispatchClaim> {
    const collection = await this.serverBookingAttemptsCollection();
    if (!this.client) throw new ServiceUnavailableException({ code: 'SERVER_BOOKING_STORE_CONFLICT' });
    return this.client.withSession({ causalConsistency: true }, async session => {
      const { _id, exerciseId, clientId } = attempt;
      const rebookingOwnsDispatch = await this.hasFprRebookingGeneration(exerciseId, clientId, session);
      const next = rebookingOwnsDispatch
        ? { ...attempt, state: 'REJECTED' as const, errorCode: 'TOURNAMENT_OPERATION_ALREADY_STARTED' }
        : attempt;
      const result = await collection.replaceOne({ _id, exerciseId, clientId, revision: expectedRevision, state: 'ADMITTED' },
        next, { session, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
      if (!result.acknowledged) throw new ServiceUnavailableException({ code: 'SERVER_BOOKING_STORE_CONFLICT' });
      if (result.modifiedCount !== 1 || rebookingOwnsDispatch) return 'STALE';
      // Each writer commits its original phase before the causal read of the other writers.
      // If they race, both can stop. Neither can miss a claim committed before its own phase.
      if (await this.hasFprBookingAttempt(exerciseId, clientId, session)
        || await this.hasFreeBookingDispatch(exerciseId, clientId, session)
        || await this.hasServerBookingDispatch(exerciseId, clientId, session, _id)) return 'BLOCKED';
      return 'CLAIMED';
    });
  }

  private async hasServerBookingDispatch(exerciseId: string, clientId: string, session: ClientSession, exceptId?: string) {
    // Historical phases may be on any CUP row. FAILED can follow an actual POST.
    return Boolean(await (await this.serverBookingAttemptsCollection()).findOne({ exerciseId, clientId,
      state: { $in: SERVER_BOOKING_DISPATCH_STATES }, ...(exceptId ? { _id: { $ne: exceptId } } : {})
    }, dispatchReadOptions(session)));
  }

  private async hasFreeBookingDispatch(exerciseId: string, clientId: string, session: ClientSession, exceptId?: string) {
    return Boolean(await (await this.collection(false)).findOne({
      'details.booking.pendingJoinPayments': { $elemMatch: {
        exerciseId, clientId, 'ownerCommand.kind': 'FREE_BOOKING', providerCreateAttemptedAt: { $exists: true },
        ...(exceptId ? { transactionId: { $ne: exceptId } } : {})
      } }
    }, dispatchReadOptions(session)));
  }

  async hasVivaTennisCheckoutMapping(exerciseId: string) {
    const collection = await this.collection(false);
    return Boolean(await collection.findOne({ $or: CHECKOUT_EXERCISE_PATHS.map(path => ({ [path]: exerciseId })) }, {
      projection: { _id: 1 }, readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 5000
    }));
  }

  private async vivaTennisCheckoutCollection() {
    await this.collection(false);
    return this.requireDb().collection<VivaTennisCheckoutAttempt>('viva_tennis_checkout_attempts_v1');
  }

  async readVivaTennisCheckout(key: string) {
    const collection = await this.vivaTennisCheckoutCollection();
    return collection.findOne({ _id: key }, {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 5000
    });
  }

  async claimVivaTennisCheckout(attempt: VivaTennisCheckoutAttempt, previous: VivaTennisCheckoutAttempt | null) {
    const collection = await this.vivaTennisCheckoutCollection();
    const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
    if (previous) {
      const saved = await collection.replaceOne({ _id: attempt._id, operationId: previous.operationId },
        attempt, { writeConcern });
      return saved.modifiedCount === 1;
    }
    try {
      return (await collection.insertOne(attempt, { writeConcern })).acknowledged;
    } catch (error) {
      if (this.toRecord(error)?.code === 11000) return false;
      throw error;
    }
  }

  async withdrawVivaTennisCheckout(attempt: VivaTennisCheckoutAttempt, previous: VivaTennisCheckoutAttempt | null) {
    // Called only by the claimant before it has attempted the Viva POST.
    const collection = await this.vivaTennisCheckoutCollection();
    const filter = { _id: attempt._id, operationId: attempt.operationId, providerTransactionId: { $exists: false } };
    const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
    if (previous) await collection.replaceOne(filter, previous, { writeConcern });
    else await collection.deleteOne(filter, { writeConcern });
  }

  async recordVivaTennisCheckoutReceipt(attempt: VivaTennisCheckoutAttempt, providerTransactionId: string) {
    const collection = await this.vivaTennisCheckoutCollection();
    const result = await collection.updateOne({
      _id: attempt._id, operationId: attempt.operationId, providerTransactionId: { $exists: false }
    }, { $set: { providerTransactionId } }, { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    return result.modifiedCount === 1;
  }

  async residency7291Collections() {
    await this.collection(false);
    const db = this.requireDb();
    return { quota: db.collection<ResidencyEntryDocument>('residency_included_entries'),
      attempts: db.collection<Residency7291Attempt>('residency_7291_checkout_operations') };
  }

  /** Chat reuses the established Mongo client. This path NEVER calls index provisioning. */
  async tournamentChatCollections() {
    const tournaments = await this.collection(false);
    return { tournaments, requests: this.requireDb().collection('tournament_chat_requests_v1'), db: this.requireDb() };
  }

  /** No index creation: bounded raw identity lookup also works after discovery snapshot expiry. */
  async readLocalParticipationTarget(publicId: string): Promise<Record<string, any> | null> {
    const collection = await this.collection(false);
    const ids = await collection.find({}, { projection: { _id: 1, id: 1 },
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000 }).limit(501).toArray();
    if (ids.length > 500 || ids.some(row => typeof row.id !== 'string')) throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_LOOKUP_UNAVAILABLE' });
    const matches = ids.filter(row => publicTournamentId(row.id) === publicId);
    if (matches.length > 1) throw new ServiceUnavailableException({ code: 'TOURNAMENT_LOCAL_LOOKUP_UNAVAILABLE' });
    if (!matches.length) return null;
    return collection.findOne({ _id: matches[0]!._id, id: matches[0]!.id }, {
      readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 2000
    });
  }

  /** Entire raw preimage fences both our concurrent commands and existing canonical writers. */
  async commitLocalParticipation(before: Record<string, any>, operation: LocalOperation,
    participants: unknown[]): Promise<Record<string, any> | null> {
    const readNext = readJoinTransition(before, operation);
    const collection = await this.collection(false);
    return collection.findOneAndUpdate({ _id: before._id,
      $expr: { $eq: ['$$ROOT', { $literal: before }] }
    }, { $set: { participants, localParticipationTenantKey: operation.tenantKey, updatedAt: operation.committedAt, ...(readNext ? { tournamentChatReadV1: readNext } : {}) },
      $push: { localParticipationOperations: operation }
    } as Document, { returnDocument: 'after', maxTimeMS: 5000 });
  }

  /** Raw admission rule: no presentation fallback and no index creation. */
  async readTournamentCheckoutOperation(id: string, phone: string, selector?: { requestKey?: string; transactionId?: string }): Promise<Record<string, any> | null> {
    const collection = await this.collection(false);
    const row = await collection.findOne(this.buildIdFilter(id), {
      projection: { 'details.booking.pendingJoinPayments': 1 }, readPreference: 'primary',
      readConcern: { level: 'majority' }, maxTimeMS: 5000 });
    // Finalized public slug payments stay in the raw dispatch history, outside owner checkout replay.
    const rows = (row?.details?.booking?.pendingJoinPayments ?? []).filter((p: Record<string, unknown>) =>
      p.phone === phone && (p.state !== 'OWNER_COMPLETED' || p.ownerCommand != null));
    if (selector) return rows.find((p: Record<string, any>) =>
      (selector.requestKey === undefined || p.ownerCommand?.requestKey === selector.requestKey)
      && (selector.transactionId === undefined || p.transactionId === selector.transactionId)) ?? null;
    return rows.find((p: Record<string, unknown>) => !['EXPIRED', 'FAILED', 'OWNER_COMPLETED', 'OWNER_CANCELLED'].includes(String(p.state)))
      ?? rows.at(-1) ?? null;
  }

  async rejectTournamentCheckoutPreparation(id: string, operation: Record<string, any>, code: string): Promise<void> {
    const collection = await this.collection(false);
    await collection.updateOne({ ...this.buildIdFilter(id), 'details.booking.pendingJoinPayments': { $elemMatch: {
      transactionId: operation.transactionId, clientId: operation.clientId, phone: operation.phone,
      state: 'PROVIDER_CREATE_PENDING', ownerCommand: operation.ownerCommand,
      providerCreateAttemptedAt: { $exists: false }, providerTransactionId: { $exists: false }, ownerReceipt: { $exists: false }
    } } }, { $set: { 'details.booking.pendingJoinPayments.$.state': 'FAILED',
      'details.booking.pendingJoinPayments.$.ownerRefusal': code,
      'details.booking.pendingJoinPayments.$.ownerNoDispatch': true } },
      { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
  }

  async abortTournamentSubscription(id: string, operation: Record<string, any>, code: string): Promise<void> {
    await this.markTournamentSubscriptionAborted(id, operation, code);
  }

  private async markTournamentSubscriptionAborted(id: string, operation: Record<string, any>, code: string,
    session?: ClientSession): Promise<boolean> {
    const collection = await this.collection(false);
    const result = await collection.updateOne({ ...this.buildIdFilter(id), 'details.booking.pendingJoinPayments': { $elemMatch: {
      transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
      ...(operation.ownerCommand?.kind === 'FPR_V5' ? { widgetId: operation.widgetId,
        exerciseId: operation.exerciseId, studioId: operation.studioId, fprBookingId: { $exists: false },
        fprPaymentAttemptedAt: { $exists: false }, fprRebooking: { $exists: false } } : {}),
      ownerCommand: operation.ownerCommand, state: 'PROVIDER_CREATE_PENDING',
      providerCreateAttemptedAt: { $exists: false }, providerTransactionId: { $exists: false },
      providerBookingId: { $exists: false }, ownerReceipt: { $exists: false }
    } } }, { $set: { 'details.booking.pendingJoinPayments.$.state': 'FAILED',
      'details.booking.pendingJoinPayments.$.ownerNoDispatch': true,
      'details.booking.pendingJoinPayments.$.ownerRefusal': code } },
      session ? { session } : { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    return result.acknowledged && result.modifiedCount === 1;
  }

  async withdrawFprReservation(id: string, operation: Record<string, any>): Promise<void> {
    if (operation.ownerCommand?.kind !== 'FPR_V5') return;
    await this.withFprTransaction(async session => {
      const guards = this.fprBookingGuards();
      const _id = this.fprBookingGuardKey(operation.exerciseId, operation.clientId);
      const guard = await guards.findOne({ _id }, { session });
      const ownedGuard = guard && guard.ownerOperationId === operation.transactionId ? guard : null;
      if (ownedGuard && (ownedGuard.reserved !== true || ownedGuard.withdrawn === true || (ownedGuard.generation ?? 1) < 2)) return;
      if (!await this.markTournamentSubscriptionAborted(id, operation, FPR_WITHDRAWN_BEFORE_DISPATCH, session)) return;
      if (!ownedGuard) return;
      // The BOOKING claim updates the same operation and guard in a transaction.
      const saved = await guards.updateOne({ _id, ownerOperationId: operation.transactionId,
        generation: ownedGuard.generation, reserved: true, withdrawn: { $exists: false } },
      { $set: { withdrawn: true }, $unset: { reserved: '' } }, { session });
      if (saved.modifiedCount !== 1) throw new ConflictException({ code: 'FPR_ORIGINAL_STATE_UNVERIFIED' });
    });
  }

  async recordFreeTournamentBookingReceipt(id: string, operation: Record<string, any>, bookingId: string): Promise<boolean> {
    const collection = await this.collection(false);
    const saved = await collection.updateOne({ ...this.buildIdFilter(id),
      'details.booking.pendingJoinPayments': { $elemMatch: {
        transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
        ownerCommand: operation.ownerCommand, state: 'PROVIDER_RESULT_UNKNOWN', ownerReceipt: { $exists: false }
      } }
    }, { $set: { 'details.booking.pendingJoinPayments.$.ownerReceipt': { bookingId } } },
    { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    return saved.acknowledged && saved.matchedCount === 1;
  }

  async bindTournamentSubscriptionCopay(id: string, operation: Record<string, any>, receipt: {
    kind: string; bookingId: string; transactionId: string; amountMinor: number; residency7291BaseMinor?: number;
  }): Promise<'PAYMENT_PENDING' | 'COMPLETED' | null> {
    const collection = await this.collection(false);
    const binding = { transactionId: operation.transactionId, clientId: operation.clientId,
      phone: operation.phone, exerciseId: operation.exerciseId, studioId: operation.studioId,
      widgetId: operation.widgetId, ownerCommand: operation.ownerCommand };
    const result = await collection.updateOne({
      ...this.buildIdFilter(id),
      $nor: [{ 'details.booking.pendingJoinPayments': { $elemMatch: {
        transactionId: { $ne: operation.transactionId }, providerTransactionId: receipt.transactionId
      } } }],
      'details.booking.pendingJoinPayments': { $elemMatch: {
        ...binding, state: 'PROVIDER_CREATE_PENDING', providerBookingId: { $exists: false },
        providerTransactionId: { $exists: false }, ownerReceipt: { $exists: false }
      } }
    }, { $set: {
      'details.booking.pendingJoinPayments.$.ownerReceipt': receipt,
      'details.booking.pendingJoinPayments.$.providerTransactionId': receipt.transactionId
    } }, { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    if (result.acknowledged && result.matchedCount === 1) return 'PAYMENT_PENDING';
    const current = await this.readTournamentCheckoutOperation(id, operation.phone, { transactionId: operation.transactionId });
    const sameReceipt = !!current && ['PROVIDER_CREATE_PENDING', 'OWNER_COMPLETED'].includes(current.state)
      && current.clientId === operation.clientId && current.ownerReceipt?.kind === receipt.kind
      && current.ownerReceipt.bookingId === receipt.bookingId && current.providerTransactionId === receipt.transactionId
      && current.ownerReceipt.transactionId === receipt.transactionId && current.ownerReceipt.amountMinor === receipt.amountMinor
      && current.ownerReceipt.residency7291BaseMinor === receipt.residency7291BaseMinor;
    if (!sameReceipt) return null;
    return current.state === 'OWNER_COMPLETED' ? 'COMPLETED' : 'PAYMENT_PENDING';
  }

  /** Provider cancellation proof has already bound this exact booking to the original operation. */
  async cancelTournamentCheckout(
    id: string, operation: Record<string, any>, bookingId: string, mappingChecks?: Document[]
  ): Promise<boolean> {
    const collection = await this.collection(false);
    const original = {
      transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
      exerciseId: operation.exerciseId, studioId: operation.studioId, widgetId: operation.widgetId,
      ownerCommand: operation.ownerCommand,
      ownerReceipt: operation.ownerReceipt ?? { $exists: false }
    };
    const result = await collection.updateOne({
      ...this.buildIdFilter(id),
      ...(mappingChecks ? { archived: { $ne: true }, status: { $nin: ['CANCELED', 'CANCELLED'] },
        $expr: { $and: mappingChecks } } : {}),
      'details.booking.pendingJoinPayments': { $elemMatch: { ...original,
        $or: [
          { state: 'OWNER_COMPLETED', providerBookingId: bookingId },
          ...(operation.ownerCommand?.kind === 'SUBSCRIPTION' && operation.ownerReceipt?.kind === 'COPAY'
            && operation.ownerReceipt.bookingId === bookingId
            ? [{ state: 'PROVIDER_CREATE_PENDING', providerBookingId: { $exists: false },
              providerTransactionId: operation.ownerReceipt.transactionId }] : []),
          ...(operation.ownerCommand?.kind === 'CHECKOUT' && operation.ownerReceipt?.transactionId
            ? [{ state: 'PROVIDER_RESULT_UNKNOWN', providerBookingId: { $exists: false },
              providerTransactionId: operation.ownerReceipt.transactionId }] : [])
        ]
      } }
    }, [{ $set: {
      participants: { $filter: { input: { $ifNull: ['$participants', []] }, as: 'participant', cond: { $not: [
        { $and: [
          { $eq: ['$$participant.id', { $literal: `owner:${operation.transactionId}` }] },
          { $eq: ['$$participant.phone', { $literal: operation.phone }] },
          { $eq: [{ $ifNull: ['$$participant.vivaBookingId', { $literal: bookingId }] }, { $literal: bookingId }] }
        ] }
      ] } } },
      'details.booking.pendingJoinPayments': { $map: { input: '$details.booking.pendingJoinPayments', as: 'op',
        in: { $cond: [{ $eq: ['$$op.transactionId', { $literal: operation.transactionId }] },
          { $mergeObjects: ['$$op', { $literal: { state: 'OWNER_CANCELLED', providerBookingId: bookingId } }] }, '$$op'] } } },
      updatedAt: new Date().toISOString()
    } }], { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    if (result.acknowledged && result.matchedCount === 1) return true;
    const current = await this.readTournamentCheckoutOperation(id, operation.phone, { transactionId: operation.transactionId });
    return current?.state === 'OWNER_CANCELLED' && current.clientId === operation.clientId
      && current.exerciseId === operation.exerciseId && current.widgetId === operation.widgetId
      && current.providerBookingId === bookingId;
  }

  async listPendingSubscriptionCopays(from: string, to: string, offset: number, limit: number) {
    const pending = {
      state: 'PROVIDER_CREATE_PENDING',
      'ownerCommand.kind': 'SUBSCRIPTION',
      'ownerReceipt.kind': 'COPAY',
      'ownerReceipt.residency7291BaseMinor': { $exists: false }
    };
    const collection = await this.collection(false);
    return collection.aggregate<{ tournamentId: string; operation: Record<string, any> }>([
      { $match: { archived: { $ne: true }, status: { $nin: ['CANCELED', 'CANCELLED'] },
        startsAt: { $gte: from, $lt: to }, 'details.booking.pendingJoinPayments': { $elemMatch: pending } } },
      { $unwind: { path: '$details.booking.pendingJoinPayments', includeArrayIndex: 'operationIndex' } },
      { $project: { tournamentId: { $ifNull: ['$id', { $toString: '$_id' }] },
        operation: '$details.booking.pendingJoinPayments', operationIndex: 1 } },
      { $match: Object.fromEntries(Object.entries(pending).map(([field, value]) => ['operation.' + field, value])) },
      { $sort: { _id: 1, operationIndex: 1 } },
      { $skip: offset },
      { $limit: limit }
    ], { readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 3500 }).toArray();
  }

  async listPendingFprPayments(offset: number, limit: number) {
    const operationPath = '$details.booking.pendingJoinPayments';
    const pending = { state: 'PROVIDER_RESULT_UNKNOWN', 'ownerCommand.kind': 'FPR_V5',
      fprRebooking: { $exists: false }, fprBookingId: { $type: 'string' }, fprPaymentAttemptedAt: { $type: 'string' } };
    const tournaments = await this.collection(false);
    return tournaments.aggregate<{ tournamentId: string; operation: Record<string, any> }>([
      { $match: { 'details.booking.pendingJoinPayments': { $elemMatch: pending } } },
      { $unwind: { path: operationPath, includeArrayIndex: 'operationIndex' } },
      { $project: { tournamentId: { $ifNull: ['$id', { $toString: '$_id' }] },
        operation: operationPath, operationIndex: 1 } },
      { $match: Object.fromEntries(Object.entries(pending).map(([field, value]) => ['operation.' + field, value])) },
      { $sort: { _id: 1, operationIndex: 1 } },
      { $skip: offset },
      { $limit: limit }
    ], { readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 3500 }).toArray();
  }

  /** Convert one existing hold to a seat atomically. No interim invoice ACK:
   * this is a paid Viva booking, not a receipt for an LK payment command. */
  async completeFprPaidBooking(id: string, operation: Record<string, any>, transactionId: string,
    mappingChecks: Document[]): Promise<boolean> {
    const { transactionId: ownerId, fprBookingId: bookingId, phone, ownerCommand } = operation;
    if (ownerCommand?.kind !== 'FPR_V5' || !Number.isSafeInteger(ownerCommand.fprStartsAt)
      || !mappingChecks.length || ![ownerId, bookingId, phone, transactionId, operation.fprPaymentAttemptedAt]
        .every(value => typeof value === 'string' && value.length)) return false;
    const collection = await this.collection(false);
    const path = 'details.booking.pendingJoinPayments';
    const participant = { id: 'owner:' + ownerId, name: 'Player', phone, vivaBookingId: bookingId,
      status: 'REGISTERED', paymentStatus: 'PAID', registeredAt: new Date().toISOString() };
    const result = await collection.updateOne({
      ...this.buildIdFilter(id), archived: { $ne: true }, status: { $in: ['PLANNED', 'REGISTRATION'] },
      $expr: { $and: [...mappingChecks, { $lt: ['$$NOW', new Date(ownerCommand.fprStartsAt)] },
        { $eq: [{ $size: { $filter: { input: { $ifNull: ['$' + path, []] }, as: 'op',
          cond: { $eq: ['$$op.transactionId', { $literal: ownerId }] } } } }, 1] }] },
      $nor: [
        { participants: { $elemMatch: { $or: [{ phone }, { vivaBookingId: bookingId }, { id: participant.id }] } } },
        { [path]: { $elemMatch: { transactionId: { $ne: ownerId }, $or: [
          { providerTransactionId: transactionId }, { providerBookingId: bookingId }, { fprBookingId: bookingId }
        ] } } }
      ],
      [path]: { $elemMatch: { transactionId: ownerId, phone, clientId: operation.clientId, ownerCommand,
        exerciseId: operation.exerciseId, studioId: operation.studioId, widgetId: operation.widgetId,
        state: 'PROVIDER_RESULT_UNKNOWN', fprBookingId: bookingId, fprPaymentAttemptedAt: operation.fprPaymentAttemptedAt,
        providerCreateAttemptedAt: { $type: 'string' }, fprRebooking: { $exists: false }, ownerReceipt: { $exists: false },
        providerBookingId: { $exists: false }, providerTransactionId: { $exists: false } } }
    }, [{ $set: {
      participants: { $concatArrays: [{ $ifNull: ['$participants', []] }, { $literal: [participant] }] },
      [path]: { $map: { input: '$' + path, as: 'op', in: { $cond: [
        { $eq: ['$$op.transactionId', { $literal: ownerId }] },
        { $mergeObjects: ['$$op', { $literal: { state: 'OWNER_COMPLETED', providerTransactionId: transactionId,
          providerBookingId: bookingId, fprSettlementSource: 'VIVA_PAID_BOOKING' } }] }, '$$op'
      ] } } },
      updatedAt: participant.registeredAt
    } }], { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    return result.acknowledged && result.modifiedCount === 1;
  }

  async completeTournamentCheckout(
    id: string, operation: Record<string, any>, bookingId: string, paid: boolean,
    display?: TournamentParticipant, mappingChecks?: Document[]
  ): Promise<boolean> {
    if (operation.ownerCommand?.kind === 'FPR_V5' && (!paid
      || typeof operation.fprPaymentAttemptedAt !== 'string' || typeof operation.providerTransactionId !== 'string')) return false;
    const collection = await this.collection(false);
    const participant = { name: 'Player', ...display, id: `owner:${operation.transactionId}`, phone: operation.phone,
      status: 'REGISTERED', paymentStatus: paid ? 'PAID' : 'UNPAID', registeredAt: new Date().toISOString(),
      vivaBookingId: bookingId };
    const result = await collection.updateOne({ ...this.buildIdFilter(id),
      ...(mappingChecks ? { archived: { $ne: true }, status: { $nin: ['CANCELED', 'CANCELLED'] },
        $expr: { $and: mappingChecks } } : {}),
      $nor: [{ participants: { $elemMatch: { phone: operation.phone, vivaBookingId: { $ne: bookingId } } } }],
      'details.booking.pendingJoinPayments': { $elemMatch: {
      transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
      ownerCommand: operation.ownerCommand,
      ...(mappingChecks ? { exerciseId: operation.exerciseId, studioId: operation.studioId,
        widgetId: operation.widgetId, providerTransactionId: operation.providerTransactionId } : {}),
      ...(operation.ownerCommand?.kind === 'SUBSCRIPTION' ? {
        ownerReceipt: paid && operation.ownerReceipt?.kind === 'COPAY' && operation.ownerReceipt.bookingId === bookingId
          ? operation.ownerReceipt : { $exists: false }
      } : {}),
      ...(operation.ownerCommand?.kind === 'FPR_V5' ? { exerciseId: operation.exerciseId, studioId: operation.studioId,
        widgetId: operation.widgetId, fprBookingId: bookingId, fprPaymentAttemptedAt: operation.fprPaymentAttemptedAt,
        providerTransactionId: operation.providerTransactionId } : {}),
      state: { $in: ['PROVIDER_CREATE_PENDING', 'PROVIDER_RESULT_UNKNOWN'] },
      ...(operation.ownerCommand?.kind === 'FPR_V5' ? { fprRebooking: { $exists: false } } : {}),
      providerBookingId: { $exists: false }
    } } }, [{ $set: {
      participants: { $cond: [{ $in: [operation.phone, { $ifNull: ['$participants.phone', []] }] }, '$participants',
        { $concatArrays: [{ $ifNull: ['$participants', []] }, { $literal: [participant] }] }] },
      'details.booking.pendingJoinPayments': { $map: { input: '$details.booking.pendingJoinPayments', as: 'op',
        in: { $cond: [{ $eq: ['$$op.transactionId', operation.transactionId] },
          { $mergeObjects: ['$$op', { state: 'OWNER_COMPLETED', providerBookingId: bookingId }] }, '$$op'] } } },
      updatedAt: new Date().toISOString()
    } }], { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    if (result.acknowledged && result.matchedCount === 1) return true;
    // A completed receipt is immutable on replay. Its participant may since
    // have been cancelled or removed by a different writer.
    const current = await this.readTournamentCheckoutOperation(id, operation.phone, {
      transactionId: operation.transactionId, requestKey: operation.ownerCommand?.requestKey
    });
    return current?.state === 'OWNER_COMPLETED' && current.clientId === operation.clientId
      && current.providerBookingId === bookingId;
  }

  async claimResidency7291Dispatch(id: string, operation: Record<string, any>, rule: TournamentAdmissionRule,
    mappingChecks: Document[]): Promise<boolean> {
    const collection = await this.collection(false);
    const scope = { ...this.buildIdFilter(id),
      archived: { $ne: true }, $expr: { $and: mappingChecks },
      status: { $nin: ['FINISHED', 'CANCELED', 'CANCELLED'] },
      gender: rule.gender, updatedAt: rule.updatedAt, accessLevels: rule.accessLevels,
      levelTolerance: rule.levelTolerance ?? { $in: [null, 0] } };
    const match = {
      transactionId: operation.transactionId, clientId: operation.clientId, phone: operation.phone,
      exerciseId: operation.exerciseId, studioId: operation.studioId, widgetId: operation.widgetId,
      ownerCommand: operation.ownerCommand, state: 'PROVIDER_CREATE_PENDING',
      providerBookingId: { $exists: false }, ownerReceipt: { $exists: false }
    };
    const result = await collection.updateOne({ ...scope,
      'details.booking.pendingJoinPayments': { $elemMatch: { ...match, providerCreateAttemptedAt: { $exists: false } } }
    }, { $set: { 'details.booking.pendingJoinPayments.$.providerCreateAttemptedAt': new Date().toISOString() } },
    { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    if (result.modifiedCount === 1) return true;
    // This claim can only precede the attempt journal's one-shot provider dispatch.
    return !!await collection.findOne({ ...scope,
      'details.booking.pendingJoinPayments': { $elemMatch: { ...match, providerCreateAttemptedAt: { $type: 'string' } } }
    }, { projection: { _id: 1 }, readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 });
  }

  /** Clear a preclaim only after the operation's separate dispatch journal is durably REFUSED. */
  async abortResidency7291Preclaim(id: string, operation: Record<string, any>) {
    const collection = await this.collection(false);
    await collection.updateOne({ ...this.buildIdFilter(id), 'details.booking.pendingJoinPayments': { $elemMatch: {
      transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
      ownerCommand: operation.ownerCommand, state: 'PROVIDER_CREATE_PENDING',
      providerTransactionId: { $exists: false }, providerBookingId: { $exists: false }, ownerReceipt: { $exists: false }
    } } }, { $set: { 'details.booking.pendingJoinPayments.$.state': 'FAILED',
      'details.booking.pendingJoinPayments.$.ownerNoDispatch': true,
      'details.booking.pendingJoinPayments.$.ownerRefusal': 'RESIDENCY_7291_ADMISSION_REFUSED' },
      $unset: { 'details.booking.pendingJoinPayments.$.providerCreateAttemptedAt': '' }
    }, { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
  }

  async claimTournamentCheckout(id: string, operation: Record<string, any>, rule: TournamentAdmissionRule,
    mappingChecks: Document[], session?: ClientSession): Promise<boolean> {
    const collection = await this.collection(false);
    if (operation.ownerCommand?.kind === 'FREE_BOOKING' && !session) {
      if (!this.client) throw new ServiceUnavailableException({ code: 'FPR_PERSISTENCE_UNAVAILABLE' });
      return this.client.withSession({ causalConsistency: true }, active =>
        this.claimTournamentCheckout(id, operation, rule, mappingChecks, active));
    }
    const free = operation.ownerCommand?.kind === 'FREE_BOOKING';
    const ordinary = operation.ownerCommand?.kind === 'CHECKOUT' || free;
    const { exerciseId, clientId, transactionId } = operation;
    const competingDispatch = async () => await this.hasFprBookingAttempt(exerciseId, clientId, session)
      || Boolean(free && session && (await this.hasServerBookingDispatch(exerciseId, clientId, session)
        || await this.hasFreeBookingDispatch(exerciseId, clientId, session, transactionId)));
    if (ordinary && await competingDispatch()) return false;
    const match = { transactionId: operation.transactionId, phone: operation.phone, clientId: operation.clientId,
      ...(operation.ownerCommand?.kind === 'FPR_V5' || free ? { exerciseId: operation.exerciseId,
        studioId: operation.studioId, widgetId: operation.widgetId } : {}),
      state: 'PROVIDER_CREATE_PENDING', ownerCommand: operation.ownerCommand, providerCreateAttemptedAt: { $exists: false } };
    const result = await collection.updateOne({ ...this.buildIdFilter(id),
      archived: { $ne: true }, $expr: { $and: mappingChecks },
      status: { $nin: ['FINISHED', 'CANCELED', 'CANCELLED'] },
      gender: rule.gender, updatedAt: rule.updatedAt, accessLevels: rule.accessLevels,
      levelTolerance: rule.levelTolerance ?? { $in: [null, 0] },
      'details.booking.pendingJoinPayments': { $elemMatch: match } }, { $set: {
        'details.booking.pendingJoinPayments.$.state': 'PROVIDER_RESULT_UNKNOWN',
        'details.booking.pendingJoinPayments.$.providerCreateAttemptedAt': new Date().toISOString() } },
      { session, ...(session?.inTransaction() ? {} : { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } }) });
    // Both paths publish their durable claims before the final cross-path read.
    // Racing claims can both hold, but cannot both reach the provider.
    return result.acknowledged && result.modifiedCount === 1 && (!ordinary || !await competingDispatch());
  }

  async claimFprBooking(id: string, operation: Record<string, any>, rule: TournamentAdmissionRule,
    mappingChecks: Document[]): Promise<boolean> {
    const { exerciseId, clientId, transactionId } = operation;
    if (operation.ownerCommand?.kind !== 'FPR_V5' || typeof exerciseId !== 'string' || !exerciseId
      || typeof clientId !== 'string' || !clientId || typeof transactionId !== 'string' || !transactionId) return false;
    return this.withFprTransaction(async session => {
      const guards = this.fprBookingGuards();
      const _id = this.fprBookingGuardKey(exerciseId, clientId);
      const existing = await guards.findOne({ _id }, { session });
      if ((existing ? existing.ownerOperationId !== transactionId || existing.reserved !== true || existing.withdrawn === true
        : await this.hasFprBookingAttempt(exerciseId, clientId, session))
        || await this.hasOrdinaryTournamentDispatch(exerciseId, clientId, session, operation.phone)
        || !await this.claimTournamentCheckout(id, operation, rule, mappingChecks, session)) return false;
      const guard = existing
        ? await guards.updateOne({ _id, ownerOperationId: transactionId, reserved: true }, { $unset: { reserved: '' } }, { session })
        : await guards.insertOne({ _id, ownerOperationId: transactionId }, { session });
      if ('modifiedCount' in guard && guard.modifiedCount !== 1) {
        throw new ConflictException({ code: 'FPR_ORIGINAL_STATE_UNVERIFIED' });
      }
      if (!guard.acknowledged) throw new ServiceUnavailableException({ code: 'FPR_ADMISSION_UNCONFIRMED' });
      return true;
    }, async (claimed, session) => claimed && !await this.hasOrdinaryTournamentDispatch(exerciseId, clientId, session, operation.phone));
  }

  private async hasOrdinaryTournamentDispatch(exerciseId: string, clientId: string, session: ClientSession,
    phone?: string): Promise<boolean> {
    const collection = await this.collection(false);
    const options = dispatchReadOptions(session);
    if (await collection.findOne({
      'details.booking.pendingJoinPayments': { $elemMatch: {
        exerciseId,
        $or: [
          { clientId, 'ownerCommand.kind': { $in: ['CHECKOUT', 'FREE_BOOKING'] },
            providerCreateAttemptedAt: { $exists: true } },
          // Non-B21 subscription admission can authorize its caller to send without another CUP claim.
          { clientId, 'ownerCommand.kind': 'SUBSCRIPTION', 'ownerCommand.residency7291': { $ne: true },
            $nor: [{ state: 'FAILED', ownerNoDispatch: true, providerCreateAttemptedAt: { $exists: false } }] },
          // Public signup predates ownerCommand and could capture only the verified phone.
          { ownerCommand: null, operationType: { $in: ['TRANSACTION', 'SUBSCRIPTION_BOOKING'] },
            $and: [
              { $or: [{ clientId }, ...(phone ? [{ phone, clientId: { $in: [null, ''] } }] : [])] },
              { $or: [{ providerCreateAttemptedAt: { $exists: true } },
                // Older purchases recorded the Viva transaction and checkout link after POST.
                { operationType: 'TRANSACTION', checkoutUrl: { $type: 'string', $ne: '' },
                  state: { $in: ['PENDING_PAYMENT', 'PAID_PENDING_FINALIZATION', 'OWNER_COMPLETED'] } }] }
            ] }
        ]
      } }
    }, options)) return true;
    return Boolean(await (await this.vivaTennisCheckoutCollection()).findOne({ exerciseId, clientId }, options))
      || await this.hasServerBookingDispatch(exerciseId, clientId, session);
  }

  private async claimLegacyJoinDispatch(tournamentId: string, attemptId: string, phone: string,
    claim: (session: ClientSession) => Promise<MongoCustomTournamentDocument | null>): Promise<CustomTournament | null> {
    const client = this.client;
    if (!client) return null;
    return client.withSession({ causalConsistency: true }, async session => {
      const prepared = await this.readTournamentCheckoutOperation(tournamentId, phone, { transactionId: attemptId });
      const exerciseIdBeforeClaim = this.pickString(prepared?.exerciseId);
      const clientIdBeforeClaim = this.pickString(prepared?.clientId);
      if (exerciseIdBeforeClaim && (clientIdBeforeClaim
        ? await this.hasFprRebookingGeneration(exerciseIdBeforeClaim, clientIdBeforeClaim, session)
        : await (await this.collection(false)).findOne({
          'details.booking.pendingJoinPayments': { $elemMatch: {
            exerciseId: exerciseIdBeforeClaim, phone, 'ownerCommand.kind': 'FPR_V5', fprRebooking: { $exists: true }
          } }
        }, dispatchReadOptions(session)))) return null;
      const document = await claim(session);
      if (!document) return null;
      const operations = document.details?.booking?.pendingJoinPayments;
      const pending = Array.isArray(operations) ? operations.find(operation =>
        operation.transactionId === attemptId && operation.phone === phone) : undefined;
      const exerciseId = this.pickString(pending?.exerciseId);
      if (!exerciseId) return null;
      const clientId = this.pickString(pending?.clientId);
      // The write is durable before reading the other side of the fence. The
      // historical phone-only path needs a causal read in the same session.
      const fprStarted = clientId ? await this.hasFprBookingAttempt(exerciseId, clientId)
        : await (await this.collection(false)).findOne({
          'details.booking.pendingJoinPayments': { $elemMatch: {
            exerciseId, phone, 'ownerCommand.kind': 'FPR_V5', providerCreateAttemptedAt: { $exists: true }
          } }
        }, { session, projection: { _id: 1 }, maxTimeMS: 3000, readPreference: 'primary', readConcern: { level: 'majority' } });
      return fprStarted ? null : this.toCustomTournament(document);
    });
  }

  async updateFprDispatch(tournamentId: string, operation: Record<string, any>,
    transition: { phase: 'BOOKING_ACK'; bookingId: string }
      | { phase: 'PAYMENT_CLAIM'; bookingId: string; at: string; mappingChecks: readonly Document[] }
      | { phase: 'PAYMENT_ACK'; bookingId: string; transactionId: string }): Promise<boolean> {
    if (operation.ownerCommand?.kind !== 'FPR_V5') return false;
    const collection = await this.collection(false);
    const path = 'details.booking.pendingJoinPayments';
    const match: Document = { transactionId: operation.transactionId, clientId: operation.clientId,
      phone: operation.phone, exerciseId: operation.exerciseId, studioId: operation.studioId,
      widgetId: operation.widgetId, ownerCommand: operation.ownerCommand, state: 'PROVIDER_RESULT_UNKNOWN',
      providerCreateAttemptedAt: { $type: 'string' }, providerBookingId: { $exists: false },
      fprRebooking: { $exists: false }, providerTransactionId: { $exists: false }, ownerReceipt: { $exists: false } };
    const update: Document = {};
    if (transition.phase === 'BOOKING_ACK') {
      match.fprBookingId = { $exists: false };
      update.fprBookingId = transition.bookingId;
    } else {
      match.fprBookingId = transition.bookingId;
      if (transition.phase === 'PAYMENT_CLAIM') {
        match.fprPaymentAttemptedAt = { $exists: false };
        update.fprPaymentAttemptedAt = transition.at;
      } else {
        match.fprPaymentAttemptedAt = { $type: 'string' };
        update.providerTransactionId = transition.transactionId;
      }
    }
    const result = await collection.updateOne({
      ...this.buildIdFilter(tournamentId),
      ...(transition.phase === 'PAYMENT_CLAIM' ? { archived: { $ne: true },
        status: { $nin: ['FINISHED', 'CANCELED', 'CANCELLED'] }, $expr: { $and: transition.mappingChecks } } : {}),
      ...(transition.phase === 'PAYMENT_ACK' ? { $nor: [{ [path]: { $elemMatch: {
        transactionId: { $ne: operation.transactionId }, providerTransactionId: transition.transactionId
      } } }] } : {}),
      [path]: { $elemMatch: match }
    }, { $set: Object.fromEntries(Object.entries(update).map(([field, value]) => [path + '.$.' + field, value])) },
    { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    return result.acknowledged && result.modifiedCount === 1;
  }

  async recordTournamentCheckoutReceipt(id: string, operation: Record<string, any>, receipt: Record<string, unknown>): Promise<void> {
    const collection = await this.collection(false);
    const result = await collection.updateOne({ ...this.buildIdFilter(id),
      'details.booking.pendingJoinPayments': { $elemMatch: { transactionId: operation.transactionId,
        phone: operation.phone, clientId: operation.clientId, ownerCommand: operation.ownerCommand,
        state: 'PROVIDER_RESULT_UNKNOWN', ownerReceipt: { $exists: false } } } },
      { $set: { 'details.booking.pendingJoinPayments.$.ownerReceipt': receipt,
        'details.booking.pendingJoinPayments.$.providerTransactionId': receipt.transactionId } },
      { writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } });
    if (!result.acknowledged || result.matchedCount !== 1) {
      const current = await this.readTournamentCheckoutOperation(id, operation.phone);
      if (current?.transactionId !== operation.transactionId
        || current?.ownerReceipt?.transactionId !== receipt.transactionId) {
        throw new ServiceUnavailableException({ code: 'TOURNAMENT_CHECKOUT_RECEIPT_UNRESOLVED' });
      }
    }
  }

  async readPublicAdmissionRule(id: string): Promise<TournamentAdmissionRule | null> {
    const collection = await this.collection(false);
    const row = await collection.findOne(this.buildIdFilter(id), {
      projection: { _id: 0, gender: 1, updatedAt: 1, accessLevels: 1, levelTolerance: 1 }, readPreference: 'primary',
      readConcern: { level: 'majority' }, maxTimeMS: 5000
    });
    if (!row || !['MALE', 'FEMALE', 'MIXED'].includes(String(row.gender))
      || typeof row.gender !== 'string' || typeof row.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(row.updatedAt))) return null;
    if (!Array.isArray(row.accessLevels) || row.accessLevels.some(x => typeof x !== 'string')
      || (row.levelTolerance != null && (typeof row.levelTolerance !== 'number' || !Number.isFinite(row.levelTolerance)))) return null;
    return { gender: row.gender as TournamentAdmissionRule['gender'], updatedAt: row.updatedAt,
      accessLevels: row.accessLevels, ...(row.levelTolerance != null ? { levelTolerance: row.levelTolerance as number } : {}) };
  }

  async appendPublicWaitlistWithAdmission(
    id: string, phone: string, participant: TournamentParticipant, rule: TournamentAdmissionRule
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const row = await collection.findOneAndUpdate({
      ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false }, gender: rule.gender, updatedAt: rule.updatedAt, ...(rule.accessLevels ? { accessLevels: rule.accessLevels, levelTolerance: rule.levelTolerance ?? { $in: [null, 0] } } : {}),
      status: { $nin: [TournamentStatus.FINISHED, TournamentStatus.CANCELED, 'CANCELLED'] },
      participants: { $not: { $elemMatch: { phone } } },
      waitlist: { $not: { $elemMatch: { phone } } },
      'details.booking.pendingJoinPayments': { $not: { $elemMatch: { phone } } }
    }, [{ $set: { waitlist: { $concatArrays: [{ $ifNull: ['$waitlist', []] }, { $literal: [participant] }] },
      updatedAt: new Date().toISOString() } }],
    { returnDocument: 'after' });
    return row ? this.toCustomTournament(row) : null;
  }

  async listFprExceptions(after: string, scope: string[] | null = null) {
    if (scope?.length === 0) return { items: [], next: null };
    const station = scope?.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const matchesStation = station ? new RegExp('^\\s*(?:' + station.join('|') + ')\\s*$', 'i') : undefined;
    const rows = await (await this.collection(false)).find({
      id: { $gt: after }, archived: { $ne: true }, 'residencyFprV5Exception.excluded': true,
      ...(matchesStation ? { $or: ['studioId', 'studioName', 'locationName', 'courtName']
        .map(field => ({ [field]: matchesStation })) } : {})
    }, { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 })
      .sort({ id: 1 }).limit(101).toArray();
    const page = rows.slice(0, 100);
    return {
      items: page.flatMap(row => {
        const tournament = this.toCustomTournament(row);
        return tournament ? [{ tournament, exception: row.residencyFprV5Exception as FprException }] : [];
      }),
      next: rows.length > page.length ? String(page.at(-1)?.id) : null
    };
  }

  async readFprException(event: FprEvent, mappingChecks: Document[], forAdmin = false): Promise<(FprException & { bindingChanged?: true }) | null> {
    const row = await (await this.collection(false)).findOne({
      ...this.buildIdFilter(event.tournamentId), archived: { $ne: true }, $expr: { $and: mappingChecks }
    }, { projection: { residencyFprV5Exception: 1 }, readConcern: { level: 'majority' },
      readPreference: 'primary', maxTimeMS: 5000 });
    if (!row) throw new ConflictException({ code: 'FPR_TARGET_CHANGED' });
    const exception = row.residencyFprV5Exception as FprException | undefined;
    if (exception && exception.eventDigest !== fprEventDigest(event)) {
      if (forAdmin) return { ...exception, bindingChanged: true };
      throw new ConflictException({ code: 'FPR_EXCEPTION_BINDING_CHANGED' });
    }
    return exception ?? null;
  }

  async writeFprException(event: FprEvent, mappingChecks: Document[], expectedRevision: number,
    excluded: boolean, reason: string, actorId: string, previousEventDigest?: string): Promise<FprException> {
    const tournaments = await this.collection(false);
    const audit = this.requireDb().collection<FprException & { _id: string }>('tournament_fpr_v5_exception_audit');
    const eventDigest = fprEventDigest(event);
    if (previousEventDigest !== undefined && (!expectedRevision || previousEventDigest === eventDigest)) {
      throw new ConflictException({ code: 'FPR_EXCEPTION_BINDING_CHANGED' });
    }
    const value: FprException = {
      eventDigest, ...(previousEventDigest ? { previousEventDigest } : {}),
      excluded, reason, actorId, revision: expectedRevision + 1, updatedAt: new Date().toISOString()
    };
    return this.withFprTransaction(async session => {
      const updated = await tournaments.updateOne({
        ...this.buildIdFilter(event.tournamentId), archived: { $ne: true }, $expr: { $and: mappingChecks },
        ...(expectedRevision ? { 'residencyFprV5Exception.eventDigest': previousEventDigest ?? eventDigest,
          'residencyFprV5Exception.revision': expectedRevision } : { residencyFprV5Exception: { $exists: false } })
      }, { $set: { residencyFprV5Exception: value } }, { session });
      if (!updated.acknowledged || updated.matchedCount !== 1) {
        throw new ConflictException({ code: 'FPR_EXCEPTION_REVISION_CHANGED' });
      }
      if (!(await audit.insertOne({ ...value, _id: eventDigest + ':' + value.revision }, { session })).acknowledged) {
        throw new ServiceUnavailableException({ code: 'FPR_EXCEPTION_UNCONFIRMED' });
      }
      return value;
    });
  }

  private async fprOperations() {
    await this.collection(false);
    return this.requireDb().collection<{
      _id: string; requestDigest: string; ownerOperationId: string; admission: FprAdmission; originalEvent?: FprEvent;
    }>('tournament_fpr_v5_operations');
  }

  async readFprOperation(identity: FprOperationIdentity) {
    return (await this.fprOperations()).findOne({ _id: fprOperationKey(identity) },
      { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 });
  }

  private fprBookingGuardKey(exerciseId: string, clientId: string): string {
    // Viva books an exercise/client pair across CUP rows, widgets and payment rights.
    return 'fpr-booking-dispatch:' + fprDigest([exerciseId, clientId]);
  }

  private fprBookingGuards() {
    // A distinct _id namespace lets existing journals keep their original-key reads.
    return this.requireDb().collection<{
      _id: string; ownerOperationId: string; generation?: number; reserved?: true; withdrawn?: true;
    }>('tournament_fpr_v5_operations');
  }

  async hasFprBookingAttempt(exerciseId: string, clientId: string, session?: ClientSession): Promise<boolean> {
    const options = dispatchReadOptions(session);
    // The alternate writer must see any acknowledged FPR claim before it can dispatch.
    const guardOptions = session ? options : { ...options, readConcern: { level: 'linearizable' as const } };
    if (await this.fprBookingGuards().findOne({ _id: this.fprBookingGuardKey(exerciseId, clientId) }, guardOptions)) return true;
    // Pre-guard rows can be archived or have their current mapping removed. Use the captured identity.
    return Boolean(await (await this.collection(false)).findOne({
      'details.booking.pendingJoinPayments': { $elemMatch: {
        'ownerCommand.kind': 'FPR_V5', exerciseId, clientId, providerCreateAttemptedAt: { $exists: true }
      } }
    }, options));
  }

  private async hasFprRebookingGeneration(exerciseId: string, clientId: string, session: ClientSession) {
    return Boolean(await this.fprBookingGuards().findOne({
      _id: this.fprBookingGuardKey(exerciseId, clientId), generation: { $gte: 2 }
    }, dispatchReadOptions(session)));
  }

  async readFprRebookSource(exerciseId: string, clientId: string, phone: string): Promise<FprRebookSource | undefined> {
    const collection = await this.collection(false);
    const options = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const, maxTimeMS: 3000 };
    const guard = await this.fprBookingGuards().findOne({ _id: this.fprBookingGuardKey(exerciseId, clientId) }, options);
    if (!guard) return;
    const generation = guard.generation ?? 1;
    if (!Number.isSafeInteger(generation) || generation < 1 || generation >= Number.MAX_SAFE_INTEGER) return;
    const match = { exerciseId, clientId, phone, transactionId: guard.ownerOperationId, 'ownerCommand.kind': 'FPR_V5' };
    const path = 'details.booking.pendingJoinPayments';
    const rows = await collection.find({ [path]: { $elemMatch: match } },
      { ...options, projection: { id: 1, [path]: 1 } }).limit(2).toArray();
    if (rows.length !== 1) return;
    const row = rows[0]!;
    const operations = (row.details?.booking?.pendingJoinPayments ?? []).filter((operation: Record<string, any>) =>
      operation.transactionId === guard.ownerOperationId);
    if (operations.length !== 1) return;
    const operation = operations[0] as Record<string, any>;
    const withdrawn = guard.withdrawn === true ||
      (guard.reserved === true && generation >= 2 && isFprWithdrawnBeforeDispatch(operation));
    return { tournamentId: String(row.id ?? row._id), operation, generation, withdrawn };
  }

  async readWithdrawnFprRebookingProof(source: FprRebookSource): Promise<FprRebookProof | undefined> {
    const { operation, generation } = source;
    if (!source.withdrawn || generation < 2 || operation.fprRebooking !== undefined
      || !isFprWithdrawnBeforeDispatch(operation)) return;
    const { exerciseId, studioId, clientId, phone, transactionId } = operation;
    const path = 'details.booking.pendingJoinPayments';
    const rows = await (await this.collection(false)).find({ [path]: { $elemMatch: {
      exerciseId, studioId, clientId, phone, 'ownerCommand.kind': 'FPR_V5',
      'fprRebooking.successorOperationId': transactionId, 'fprRebooking.generation': generation - 1
    } } }, { ...dispatchReadOptions(), projection: { [path]: 1 } }).limit(2).toArray();
    const matches = rows.flatMap(row => (row.details?.booking?.pendingJoinPayments ?? []).filter((prior: Record<string, any>) =>
      prior.transactionId !== transactionId && prior.exerciseId === exerciseId && prior.studioId === studioId
      && prior.clientId === clientId && prior.phone === phone && prior.ownerCommand?.kind === 'FPR_V5'
      && prior.fprRebooking?.successorOperationId === transactionId && prior.fprRebooking.generation === generation - 1));
    if (matches.length !== 1) return;
    const { bookingId, financialOutcome, transactionId: originalTransactionId, verifiedAt } = matches[0].fprRebooking;
    const validId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
    if (!validId(bookingId) || typeof verifiedAt !== 'string' || !Number.isFinite(Date.parse(verifiedAt))
      || (financialOutcome !== 'NO_PAYMENT_DISPATCHED' && financialOutcome !== 'FULLY_REFUNDED')
      || (financialOutcome === 'FULLY_REFUNDED' ? !validId(originalTransactionId) : originalTransactionId !== undefined)) return;
    return { ...source, bookingId, financialOutcome, transactionId: originalTransactionId, verifiedAt };
  }

  private async advanceFprRebooking(pending: Record<string, any>, proof: FprRebookProof, session: ClientSession) {
    const { operation, tournamentId, generation, bookingId, financialOutcome, transactionId, withdrawn } = proof;
    const _id = this.fprBookingGuardKey(pending.exerciseId, pending.clientId);
    const refused = () => new ConflictException({ code: 'FPR_ORIGINAL_STATE_UNVERIFIED' });
    if (operation.clientId !== pending.clientId || operation.phone !== pending.phone
      || operation.exerciseId !== pending.exerciseId || operation.studioId !== pending.studioId
      || (withdrawn ? !isFprWithdrawnBeforeDispatch(operation) : operation.fprBookingId !== bookingId)
      || operation.fprRebooking !== undefined
      || await this.hasOrdinaryTournamentDispatch(pending.exerciseId, pending.clientId, session, pending.phone)) throw refused();
    // Older reserved guards can still point at an already withdrawn journal. The exact
    // FAILED/no-dispatch row and predecessor proof above are required in both cases.
    const expectedGuard = withdrawn ? { generation, $or: [
      { withdrawn: true as const, reserved: { $exists: false } },
      { withdrawn: { $exists: false }, reserved: true as const }
    ] } : { reserved: { $exists: false }, withdrawn: { $exists: false },
      ...(generation === 1 ? { $or: [{ generation: { $exists: false } }, { generation }] } : { generation }) };
    const guard = await this.fprBookingGuards().updateOne({ _id, ownerOperationId: operation.transactionId, ...expectedGuard },
      { $set: { ownerOperationId: pending.transactionId, generation: generation + 1, reserved: true },
        $unset: { withdrawn: '' } }, { session });
    if (guard.modifiedCount !== 1) throw refused();

    const path = 'details.booking.pendingJoinPayments';
    const evidence = { bookingId, financialOutcome, ...(transactionId ? { transactionId } : {}),
      successorOperationId: pending.transactionId, generation, verifiedAt: proof.verifiedAt ?? new Date().toISOString(),
      ...(withdrawn ? { viaWithdrawnReservation: true } : {}) };
    const ownedParticipant = { $and: [
      { $eq: ['$$participant.id', { $literal: 'owner:' + operation.transactionId }] },
      { $eq: ['$$participant.phone', { $literal: operation.phone }] },
      { $eq: ['$$participant.vivaBookingId', { $literal: bookingId }] }
    ] };
    // Match the exact prior row. A concurrent payment claim changes its bytes and invalidates this proof.
    const result = await (await this.collection(false)).updateOne({
      ...this.buildIdFilter(tournamentId),
      $expr: { $in: [{ $literal: operation }, { $ifNull: ['$' + path, []] }] }
    }, [{ $set: {
      [path]: { $map: { input: '$' + path, as: 'op', in: { $cond: [
        { $eq: ['$$op', { $literal: operation }] },
        { $mergeObjects: ['$$op', { $literal: { fprRebooking: evidence } }] }, '$$op'
      ] } } },
      ...(withdrawn ? {} : { participants: { $filter: { input: { $ifNull: ['$participants', []] }, as: 'participant',
        cond: { $not: [ownedParticipant] } } } })
    } }], { session });
    if (result.modifiedCount !== 1) throw refused();
  }

  async reserveFprOperation(request: FprRequest, pending: Record<string, any>, admission: FprAdmission,
    rule: TournamentAdmissionRule, mappingChecks: Document[], rebook?: FprRebookProof) {
    const operations = await this.fprOperations();
    const _id = fprOperationKey(request);
    const requestDigest = fprRequestDigest(request);
    return this.withFprTransaction(async session => {
      const prior = await operations.findOne({ _id }, { session });
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new ConflictException({ code: 'FPR_OPERATION_BINDING_MISMATCH' });
        return prior;
      }
      if (rebook) await this.advanceFprRebooking(pending, rebook, session);
      else if (await this.hasFprBookingAttempt(request.exerciseId, request.clientId, session)) {
        throw new ConflictException({ code: 'FPR_ORIGINAL_STATE_UNVERIFIED' });
      }
      if (!await this.reservePublicJoinPayment(request.tournamentId, pending, rule, { session, mappingChecks, admission })) {
        throw new ConflictException({ code: 'FPR_RULE_OR_CAPACITY_CHANGED' });
      }
      const originalEvent: FprEvent = { tenantKey: request.tenantKey, tournamentId: request.tournamentId,
        exerciseId: request.exerciseId, studioId: request.studioId };
      const result = { _id, requestDigest, ownerOperationId: pending.transactionId as string, admission, originalEvent };
      if (!(await operations.insertOne(result, { session })).acknowledged) {
        throw new ServiceUnavailableException({ code: 'FPR_ADMISSION_UNCONFIRMED' });
      }
      return result;
    });
  }

  private async withFprTransaction<T>(work: (session: ClientSession) => Promise<T>,
    afterCommit?: (result: T, session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client?.startSession({ causalConsistency: true });
    if (!session) throw new ServiceUnavailableException({ code: 'FPR_PERSISTENCE_UNAVAILABLE' });
    try {
      const result = await session.withTransaction(() => work(session), {
        readPreference: 'primary', readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority', j: true },
        timeoutMS: 8000
      });
      return afterCommit ? await afterCommit(result, session) : result;
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException({ code: 'FPR_ADMISSION_UNCONFIRMED' });
    } finally {
      await session.endSession();
    }
  }

  // The diagnostic read must match every reservation predicate except capacity.
  private joinReservationFilter(id: string, pending: Record<string, unknown>, phone: string, transactionId: string,
    admissionRule?: TournamentAdmissionRule, fpr?: { mappingChecks: Document[]; admission: FprAdmission }, full = false) {
    return {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        ...(admissionRule ? { gender: admissionRule.gender, updatedAt: admissionRule.updatedAt, ...(admissionRule.accessLevels ? { accessLevels: admissionRule.accessLevels, levelTolerance: admissionRule.levelTolerance ?? { $in: [null, 0] } } : {}) } : {}),
        ...(fpr ? { archived: { $ne: true }, ...(fpr.admission.exceptionRevision ? {
          'residencyFprV5Exception.eventDigest': fpr.admission.eventDigest,
          'residencyFprV5Exception.revision': fpr.admission.exceptionRevision,
          'residencyFprV5Exception.excluded': false
        } : { residencyFprV5Exception: { $exists: false } }) } : {}),
        status: { $nin: [TournamentStatus.FINISHED, TournamentStatus.CANCELED, 'CANCELLED'] },
        participants: { $not: { $elemMatch: { phone } } },
        waitlist: { $not: { $elemMatch: { phone } } },
        'details.booking.pendingJoinPayments': {
          $not: {
            $elemMatch: {
              $or: [
                { transactionId },
                ...(pending.ownerCommand && typeof pending.ownerCommand === 'object'
                  ? [{ phone, 'ownerCommand.requestKey': (pending.ownerCommand as Record<string, unknown>).requestKey }]
                  : []),
                {
                  phone,
                  fprRebooking: { $exists: false },
                  $or: [
                    {
                      state: {
                        $in: [
                          'PENDING_PAYMENT',
                          'PROVIDER_CREATE_PENDING',
                          'PROVIDER_RESULT_UNKNOWN',
                          'BOOKING_CREATION_IN_PROGRESS',
                          'PAID_PENDING_FINALIZATION'
                        ]
                      }
                    },
                    { state: { $exists: false } }
                  ]
                }
              ]
            }
          }
        },
        $expr: { $and: [...(fpr?.mappingChecks ?? []), {
          [full ? '$gte' : '$lt']: [
            {
              $add: [
                { $size: { $ifNull: ['$participants', []] } },
                {
                  $size: {
                    $filter: {
                      input: { $ifNull: ['$details.booking.pendingJoinPayments', []] },
                      as: 'payment',
                      cond: { $and: [
                        { $eq: [{ $type: '$$payment.fprRebooking' }, 'missing'] },
                        { $or: [
                          {
                            $in: [
                              '$$payment.state',
                              [
                                'PENDING_PAYMENT',
                                'PROVIDER_CREATE_PENDING',
                                'PROVIDER_RESULT_UNKNOWN',
                                'BOOKING_CREATION_IN_PROGRESS',
                                'PAID_PENDING_FINALIZATION'
                              ]
                            ]
                          },
                          { $eq: [{ $ifNull: ['$$payment.state', null] }, null] }
                        ] }
                      ] }
                    }
                  }
                }
              ]
            },
            { $max: [2, { $ifNull: ['$maxPlayers', 8] }] }
          ]
        }] }
      } as Filter<MongoCustomTournamentDocument>;
  }

  async subscriptionCapacityFull(id: string, pending: Record<string, unknown>, rule?: TournamentAdmissionRule): Promise<boolean> {
    const phone = this.pickString(pending.phone);
    const transactionId = this.pickString(pending.transactionId);
    if (!phone || !transactionId || !rule?.updatedAt || !this.pickString(pending.clientId)) return false;
    const collection = await this.collection();
    const filter = this.joinReservationFilter(id, pending, phone, transactionId, rule, undefined, true);
    const match = await collection.findOne({
      ...filter, archived: { $ne: true },
      $and: [{ 'details.booking.pendingJoinPayments': { $not: { $elemMatch: {
        $or: [{ phone }, { clientId: pending.clientId }]
      } } } }]
    } as Filter<MongoCustomTournamentDocument>, { projection: { _id: 1 }, readPreference: 'primary', readConcern: { level: 'majority' } });
    return !!match;
  }

  async reservePublicJoinPayment(
    id: string,
    pending: Record<string, unknown>,
    admissionRule?: TournamentAdmissionRule,
    fpr?: { session: ClientSession; mappingChecks: Document[]; admission: FprAdmission }
  ): Promise<CustomTournament | null> {
    const collection = await this.collection(!fpr);
    const phone = this.pickString(pending.phone);
    const transactionId = this.pickString(pending.transactionId);
    if (!phone || !transactionId) {
      return null;
    }
    const ownerKind = this.toRecord(pending.ownerCommand)?.kind;
    if ((ownerKind === 'CHECKOUT' || ownerKind === 'FREE_BOOKING')
      && typeof pending.exerciseId === 'string' && typeof pending.clientId === 'string'
      && await this.hasFprBookingAttempt(pending.exerciseId, pending.clientId)) return null;
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      this.joinReservationFilter(id, pending, phone, transactionId, admissionRule, fpr),
      [{
        $set: {
          // Legacy imports can store a null parent. Initialize it while reserving the seat.
          details: {
            $mergeObjects: ['$details', {
              booking: {
                $mergeObjects: ['$details.booking', {
                  pendingJoinPayments: {
                    $concatArrays: [
                      { $ifNull: ['$details.booking.pendingJoinPayments', []] },
                      { $literal: [pending] }
                    ]
                  }
                }]
              }
            }]
          },
          updatedAt
        }
      }],
      { returnDocument: 'after', ...(fpr ? { session: fpr.session } : {
        writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 }
      }) }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async claimPublicJoinTransactionCreate(
    id: string,
    attemptId: string,
    phone: string,
    attemptedAt: string,
    admissionRule?: TournamentAdmissionRule
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    return this.claimLegacyJoinDispatch(id, attemptId, phone, session => collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        archived: { $ne: true },
        ...(admissionRule ? { gender: admissionRule.gender, updatedAt: admissionRule.updatedAt,
          accessLevels: admissionRule.accessLevels, levelTolerance: admissionRule.levelTolerance ?? { $in: [null, 0] } } : {}),
        status: { $nin: [TournamentStatus.FINISHED, TournamentStatus.CANCELED, 'CANCELLED'] },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId: attemptId,
            phone,
            operationType: 'TRANSACTION',
            state: 'PROVIDER_CREATE_PENDING',
            providerCreateAttemptedAt: { $exists: false }
          }
        }
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].state':
            'PROVIDER_RESULT_UNKNOWN',
          'details.booking.pendingJoinPayments.$[payment].providerCreateAttemptedAt': attemptedAt,
          updatedAt: attemptedAt
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': attemptId,
          'payment.phone': phone,
          'payment.operationType': 'TRANSACTION',
          'payment.state': 'PROVIDER_CREATE_PENDING',
          'payment.providerCreateAttemptedAt': { $exists: false }
        }],
        session, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 },
        returnDocument: 'after'
      }
    ));
  }

  async bindPublicJoinTransaction(
    id: string,
    attemptId: string,
    phone: string,
    providerTransactionId: string,
    providerResult: {
      checkoutUrl: string;
      amountMinor: number;
      paymentExpiresAt: string;
    }
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId: attemptId,
            phone,
            operationType: 'TRANSACTION',
            state: 'PROVIDER_RESULT_UNKNOWN',
            providerTransactionId
          }
        },
        $nor: [{
          'details.booking.pendingJoinPayments': {
            $elemMatch: {
              transactionId: { $ne: attemptId },
              providerTransactionId
            }
          }
        }]
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].providerTransactionId':
            providerTransactionId,
          'details.booking.pendingJoinPayments.$[payment].checkoutUrl': providerResult.checkoutUrl,
          'details.booking.pendingJoinPayments.$[payment].amountMinor': providerResult.amountMinor,
          'details.booking.pendingJoinPayments.$[payment].paymentExpiresAt':
            providerResult.paymentExpiresAt,
          'details.booking.pendingJoinPayments.$[payment].state': 'PENDING_PAYMENT',
          updatedAt
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': attemptId,
          'payment.phone': phone,
          'payment.operationType': 'TRANSACTION',
          'payment.state': 'PROVIDER_RESULT_UNKNOWN',
          'payment.providerTransactionId': providerTransactionId
        }],
        returnDocument: 'after'
      }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async recordPublicJoinTransactionProviderIdentity(
    id: string,
    attemptId: string,
    phone: string,
    providerTransactionId: string
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId: attemptId,
            phone,
            operationType: 'TRANSACTION',
            state: 'PROVIDER_RESULT_UNKNOWN',
            $or: [
              { providerTransactionId: { $exists: false } },
              { providerTransactionId }
            ]
          }
        },
        $nor: [{
          'details.booking.pendingJoinPayments': {
            $elemMatch: {
              transactionId: { $ne: attemptId },
              providerTransactionId
            }
          }
        }]
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].providerTransactionId':
            providerTransactionId,
          updatedAt
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': attemptId,
          'payment.phone': phone,
          'payment.operationType': 'TRANSACTION',
          'payment.state': 'PROVIDER_RESULT_UNKNOWN'
        }],
        returnDocument: 'after'
      }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async markPublicJoinPaymentPaid(
    id: string,
    transactionId: string,
    phone: string,
    verifiedPayment: Record<string, unknown>
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId,
            phone,
            state: {
              $in: [
                'PENDING_PAYMENT',
                'BOOKING_CREATION_IN_PROGRESS',
                'PAID_PENDING_FINALIZATION'
              ]
            }
          }
        }
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].state': 'PAID_PENDING_FINALIZATION',
          'details.booking.pendingJoinPayments.$[payment].verifiedPayment': verifiedPayment,
          updatedAt
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': transactionId,
          'payment.phone': phone,
          'payment.state': {
            $in: [
              'PENDING_PAYMENT',
              'BOOKING_CREATION_IN_PROGRESS',
              'PAID_PENDING_FINALIZATION'
            ]
          }
        }],
        returnDocument: 'after'
      }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async claimPublicJoinSubscriptionBooking(
    id: string,
    operationId: string,
    phone: string,
    claimId: string,
    claimedAt: string,
    claimExpiresAt: string
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    return this.claimLegacyJoinDispatch(id, operationId, phone, session => collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        archived: { $ne: true },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId: operationId,
            phone,
            operationType: 'SUBSCRIPTION_BOOKING',
            state: 'PENDING_PAYMENT',
            providerBookingId: { $exists: false }
          }
        }
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].state':
            'BOOKING_CREATION_IN_PROGRESS',
          'details.booking.pendingJoinPayments.$[payment].bookingClaimId': claimId,
          'details.booking.pendingJoinPayments.$[payment].bookingClaimExpiresAt': claimExpiresAt,
          'details.booking.pendingJoinPayments.$[payment].providerCreateAttemptedAt': claimedAt,
          updatedAt: claimedAt
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': operationId,
          'payment.phone': phone,
          'payment.operationType': 'SUBSCRIPTION_BOOKING',
          'payment.state': 'PENDING_PAYMENT',
          'payment.providerBookingId': { $exists: false }
        }],
        session, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 },
        returnDocument: 'after'
      }
    ));
  }

  async bindPublicJoinSubscriptionBooking(
    id: string,
    operationId: string,
    phone: string,
    providerBookingId: string
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId: operationId,
            phone,
            operationType: 'SUBSCRIPTION_BOOKING',
            state: { $in: ['PENDING_PAYMENT', 'BOOKING_CREATION_IN_PROGRESS'] },
            $or: [
              { providerBookingId: { $exists: false } },
              { providerBookingId }
            ]
          }
        },
        $nor: [{
          'details.booking.pendingJoinPayments': {
            $elemMatch: {
              transactionId: { $ne: operationId },
              providerBookingId
            }
          }
        }]
      } as Filter<MongoCustomTournamentDocument>,
      {
        $set: {
          'details.booking.pendingJoinPayments.$[payment].providerBookingId': providerBookingId,
          'details.booking.pendingJoinPayments.$[payment].state': 'PENDING_PAYMENT',
          updatedAt
        },
        $unset: {
          'details.booking.pendingJoinPayments.$[payment].bookingClaimId': '',
          'details.booking.pendingJoinPayments.$[payment].bookingClaimExpiresAt': ''
        }
      } as Document,
      {
        arrayFilters: [{
          'payment.transactionId': operationId,
          'payment.phone': phone,
          'payment.operationType': 'SUBSCRIPTION_BOOKING',
          'payment.state': { $in: ['PENDING_PAYMENT', 'BOOKING_CREATION_IN_PROGRESS'] }
        }],
        returnDocument: 'after'
      }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async appendPublicParticipantIfCapacity(
    id: string,
    phone: string,
    participant: TournamentParticipant,
    admissionRule?: TournamentAdmissionRule
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        ...(admissionRule ? { gender: admissionRule.gender, updatedAt: admissionRule.updatedAt, ...(admissionRule.accessLevels ? { accessLevels: admissionRule.accessLevels, levelTolerance: admissionRule.levelTolerance ?? { $in: [null, 0] } } : {}) } : {}),
        status: { $nin: [TournamentStatus.FINISHED, TournamentStatus.CANCELED, 'CANCELLED'] },
        participants: { $not: { $elemMatch: { phone } } },
        waitlist: { $not: { $elemMatch: { phone } } },
        'details.booking.pendingJoinPayments': {
          $not: {
            $elemMatch: {
              phone,
              $or: [
                {
                  state: {
                    $in: [
                      'PENDING_PAYMENT',
                      'PROVIDER_CREATE_PENDING',
                      'PROVIDER_RESULT_UNKNOWN',
                      'BOOKING_CREATION_IN_PROGRESS',
                      'PAID_PENDING_FINALIZATION'
                    ]
                  }
                },
                { state: { $exists: false } }
              ]
            }
          }
        },
        $expr: {
          $lt: [
            {
              $add: [
                { $size: { $ifNull: ['$participants', []] } },
                {
                  $size: {
                    $filter: {
                      input: { $ifNull: ['$details.booking.pendingJoinPayments', []] },
                      as: 'payment',
                      cond: {
                        $or: [
                          {
                            $in: [
                              '$$payment.state',
                              [
                                'PENDING_PAYMENT',
                                'PROVIDER_CREATE_PENDING',
                                'PROVIDER_RESULT_UNKNOWN',
                                'BOOKING_CREATION_IN_PROGRESS',
                                'PAID_PENDING_FINALIZATION'
                              ]
                            ]
                          },
                          { $eq: [{ $ifNull: ['$$payment.state', null] }, null] }
                        ]
                      }
                    }
                  }
                }
              ]
            },
            { $max: [2, { $ifNull: ['$maxPlayers', 8] }] }
          ]
        }
      } as Filter<MongoCustomTournamentDocument>,
      {
        $push: { participants: participant },
        $set: { updatedAt }
      } as Document,
      { returnDocument: 'after' }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  async finalizePublicJoinPayment(
    id: string,
    transactionId: string,
    phone: string,
    participant: TournamentParticipant
  ): Promise<CustomTournament | null> {
    const collection = await this.collection();
    const updatedAt = new Date().toISOString();
    const document = await collection.findOneAndUpdate(
      {
        ...this.buildIdFilter(id), localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false },
        status: { $nin: [TournamentStatus.FINISHED, TournamentStatus.CANCELED, 'CANCELLED'] },
        participants: { $not: { $elemMatch: { phone } } },
        'details.booking.pendingJoinPayments': {
          $elemMatch: {
            transactionId,
            phone,
            state: 'PAID_PENDING_FINALIZATION'
          }
        },
        $expr: {
          $lt: [
            { $size: { $ifNull: ['$participants', []] } },
            { $max: [2, { $ifNull: ['$maxPlayers', 8] }] }
          ]
        }
      } as Filter<MongoCustomTournamentDocument>,
      {
        $push: { participants: participant },
        $set: { updatedAt, 'details.booking.pendingJoinPayments.$[payment].state': 'OWNER_COMPLETED' }
      } as Document,
      { arrayFilters: [{ 'payment.transactionId': transactionId, 'payment.phone': phone,
        'payment.state': 'PAID_PENDING_FINALIZATION' }],
        writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 }, returnDocument: 'after' }
    );
    return document ? this.toCustomTournament(document) : null;
  }

  private async collection(ensureIndexes = true): Promise<Collection<MongoCustomTournamentDocument>> {
    if (!this.mongoUri) {
      throw new InternalServerErrorException(
        'Custom tournaments MongoDB requires TOURNAMENTS_MONGODB_URI or MONGODB_URI'
      );
    }

    if (!this.db) {
      if (!this.connectionPromise) {
        const client = new MongoClient(this.mongoUri, {
          serverSelectionTimeoutMS: 5000,
          maxPoolSize: 10,
          writeConcern: {
            w: 'majority',
            j: true,
            wtimeoutMS: 5000
          }
        });
        this.client = client;
        this.connectionPromise = client.connect()
          .then(() => client.db(this.mongoDbName))
          .catch((error) => {
            if (this.client === client) {
              this.client = undefined;
              this.db = undefined;
              this.connectionPromise = undefined;
            }
            throw error;
          });
      }
      this.db = await this.connectionPromise;
    }

    const collection = this.requireDb().collection<MongoCustomTournamentDocument>(this.collectionName);
    if (ensureIndexes && !this.indexesEnsured) {
      try {
        await ensureMongoIndex(collection, { id: 1 }, { unique: true });
        await ensureMongoIndex(collection, { slug: 1 }, { unique: true });
        await ensureMongoIndex(collection,
          { sourceTournamentId: 1 },
          {
            unique: true,
            partialFilterExpression: { sourceTournamentId: { $type: 'string' } }
          }
        );
        await ensureMongoIndex(collection,
          { exerciseId: 1 },
          { partialFilterExpression: { exerciseId: { $type: 'string' } } }
        );
        await ensureMongoIndex(collection,
          { 'details.booking.pendingJoinPayments.providerTransactionId': 1 },
          {
            name: 'tournament_pending_provider_transaction_uq',
            unique: true,
            sparse: true
          }
        );
      } catch (error) {
        if (isMongoIndexReadinessError(error)) throw error;
        this.logger.warn(`Failed to ensure custom tournaments indexes: ${String(error)}`);
      }
      this.indexesEnsured = true;
    }
    return collection;
  }

  // The display-only record never participates in chat ownership or booking operations.
  async organizerDisplayCollection() {
    await this.collection(false);
    return this.requireDb().collection<import('./viva-organizer-display').DisplayDocument>(
      'viva_organizer_display_v1', { readConcern: { level: 'majority' }, readPreference: 'primary' }
    );
  }

  private requireDb(): Db {
    if (!this.db) {
      throw new InternalServerErrorException('Custom tournaments MongoDB is not connected');
    }
    return this.db;
  }

  private toCustomTournament(document: MongoCustomTournamentDocument): CustomTournament | null {
    const id = this.pickString(document.id) ?? this.readObjectId(document._id);
    const slug = this.pickString(document.slug);
    const name = this.pickString(document.name);
    if (!id || !slug || !name) {
      return null;
    }

    const participants = this.normalizeParticipants(document.participants, 'REGISTERED');
    const waitlist = this.normalizeParticipants(document.waitlist, 'WAITLIST');
    const skin = this.normalizeSkin(document.skin);
    const mechanics = this.normalizeMechanics(document.mechanics);
    const startsAt = this.pickString(document.startsAt) ?? undefined;
    const endsAt = this.pickString(document.endsAt) ?? undefined;
    const status = this.normalizeStatus(
      this.pickString(document.status),
      startsAt,
      endsAt
    );
    const statusAudit = this.normalizeStatusAudit(this.toRecord(document.details)?.statusAudit);

    return {
      id,
      source: 'CUSTOM',
      name,
      status,
      rawStatus: this.pickString(document.status) ?? undefined,
      exerciseId: this.pickString(document.exerciseId) ?? undefined,
      slug,
      publicUrl: this.buildPublicUrl(slug, id, startsAt),
      sourceTournamentId: this.pickString(document.sourceTournamentId) ?? undefined,
      tournamentType: this.pickString(document.tournamentType) ?? 'AMERICANO',
      isPublic: this.normalizeIsPublic(document.isPublic),
      accessLevels: this.normalizeLevels(document.accessLevels),
      // Raw stored value: the admission rule treats absent as 0 and anything invalid as closed.
      ...(document.levelTolerance !== undefined ? { levelTolerance: document.levelTolerance } : {}),
      gender: this.normalizeGender(document.gender),
      maxPlayers: this.pickPositiveInteger(document.maxPlayers) ?? 8,
      participants,
      waitlist,
      participantsCount: participants.length,
      paidParticipantsCount: participants.filter((item) => item.paymentStatus === 'PAID').length,
      waitlistCount: waitlist.length,
      allowedManagerPhones: this.normalizePhoneList(document.allowedManagerPhones),
      publicationCommunityIds: this.normalizeCommunityIds(document.publicationCommunityIds),
      studioId: this.pickString(document.studioId) ?? undefined,
      studioName: this.pickString(document.studioName) ?? undefined,
      courtName: this.pickString(document.courtName) ?? undefined,
      locationName: this.pickString(document.locationName) ?? undefined,
      trainerId: this.pickString(document.trainerId) ?? undefined,
      trainerName: this.pickString(document.trainerName) ?? undefined,
      trainerAvatarUrl: this.pickNullableString(document.trainerAvatarUrl) ?? undefined,
      exerciseTypeId: this.pickString(document.exerciseTypeId) ?? undefined,
      pricePopover: this.normalizePricePopover(document.pricePopover) ?? undefined,
      hasFriendlySubscriptionTag: document.hasFriendlySubscriptionTag === true,
      summerSubscriptionOffer:
        this.normalizeSummerSubscriptionOffer(document.summerSubscriptionOffer) ?? undefined,
      pricingSnapshotStatus:
        this.normalizePricingSnapshotStatus(document.pricingSnapshotStatus) ?? undefined,
      pricingSnapshotUpdatedAt: this.pickString(document.pricingSnapshotUpdatedAt) ?? undefined,
      pricingSnapshotVersion: this.pickPositiveInteger(document.pricingSnapshotVersion) ?? undefined,
      startsAt,
      endsAt,
      createdAt: this.pickString(document.createdAt) ?? undefined,
      updatedAt: this.pickString(document.updatedAt) ?? undefined,
      skin,
      mechanics,
      changeLog: this.normalizeChangeLog(document.changeLog),
      statusAudit,
      createdBy: this.normalizeActor(document.createdBy),
      updatedBy: this.normalizeActor(document.updatedBy),
      details: this.normalizeDetailsRecord(document)
    };
  }

  private async buildCreateDocument(
    mutation: CreateCustomTournamentMutation,
    options?: {
      id?: string;
      slug?: string;
      createdAt?: string;
    }
  ): Promise<MongoCustomTournamentDocument> {
    const now = new Date().toISOString();
    const id = this.pickString(options?.id) ?? new ObjectId().toHexString();
    const slug = await this.ensureUniqueSlug(
      options?.slug ?? mutation.slug ?? mutation.name ?? id,
      id
    );
    const actor = this.toActorRecord(mutation.actor, now);
    const normalizedActor = this.normalizeActor(actor);
    const createdLog = actor
      ? this.buildCreateChangeLogEntry(
          id,
          now,
          actor,
          mutation.mechanics
        )
      : undefined;
    const status = mutation.status ?? TournamentStatus.REGISTRATION;
    const detailsPayload = this.toRecord(mutation.details) ?? {};
    const statusReason = this.pickString(mutation.statusReason) ?? undefined;
    const statusSource = this.pickString(mutation.statusSource) ?? undefined;
    if (status === TournamentStatus.CANCELED || statusReason) {
      detailsPayload.statusAudit = this.buildStatusAuditTrail({
        previous: this.normalizeStatusAudit(detailsPayload.statusAudit),
        at: now,
        toStatus: status,
        reason: statusReason,
        actor: normalizedActor,
        source: statusSource,
        auto: mutation.autoStatusChange === true
      });
    }

    return {
      id,
      source: 'CUSTOM',
      slug,
      sourceTournamentId: this.pickString(mutation.sourceTournamentId) ?? null,
      sourceTournamentSnapshot: this.isRecord(mutation.sourceTournamentSnapshot)
        ? mutation.sourceTournamentSnapshot
        : null,
      exerciseId: this.pickString(mutation.exerciseId) ?? null,
      details: Object.keys(detailsPayload).length > 0 ? detailsPayload : null,
      name: this.pickString(mutation.name) ?? `Турнир ${id}`,
      status,
      startsAt: this.pickString(mutation.startsAt) ?? null,
      endsAt: this.pickString(mutation.endsAt) ?? null,
      tournamentType: this.pickString(mutation.tournamentType) ?? 'AMERICANO',
      isPublic: this.normalizeIsPublic(mutation.isPublic),
      accessLevels: this.normalizeLevels(mutation.accessLevels),
      levelTolerance: mutation.levelTolerance === undefined
        ? LEVEL_TOLERANCE_NEW_TOURNAMENT_DEFAULT
        : this.validateLevelTolerance(mutation.levelTolerance),
      gender: this.normalizeGender(mutation.gender),
      maxPlayers: this.pickPositiveInteger(mutation.maxPlayers) ?? 8,
      participants: this.normalizeParticipants(mutation.participants, 'REGISTERED'),
      waitlist: this.normalizeParticipants(mutation.waitlist, 'WAITLIST'),
      allowedManagerPhones: this.normalizePhoneList(mutation.allowedManagerPhones),
      publicationCommunityIds: this.normalizeCommunityIds(mutation.publicationCommunityIds),
      studioId: this.pickString(mutation.studioId) ?? null,
      studioName: this.pickString(mutation.studioName) ?? null,
      courtName: this.pickString(mutation.courtName) ?? null,
      locationName: this.pickString(mutation.locationName) ?? null,
      trainerId: this.pickString(mutation.trainerId) ?? null,
      trainerName: this.pickString(mutation.trainerName) ?? null,
      trainerAvatarUrl: this.pickNullableString(mutation.trainerAvatarUrl) ?? null,
      exerciseTypeId: this.pickString(mutation.exerciseTypeId) ?? null,
      pricePopover: this.normalizePricePopover(mutation.pricePopover),
      hasFriendlySubscriptionTag: mutation.hasFriendlySubscriptionTag === true,
      summerSubscriptionOffer: this.normalizeSummerSubscriptionOffer(
        mutation.summerSubscriptionOffer
      ),
      pricingSnapshotStatus:
        this.normalizePricingSnapshotStatus(mutation.pricingSnapshotStatus) ?? null,
      pricingSnapshotUpdatedAt: this.pickString(mutation.pricingSnapshotUpdatedAt) ?? null,
      pricingSnapshotVersion: this.pickPositiveInteger(mutation.pricingSnapshotVersion) ?? null,
      skin: this.normalizeSkin(mutation.skin),
      mechanics: this.normalizeMechanics(mutation.mechanics),
      changeLog: createdLog ? [createdLog] : [],
      createdBy: normalizedActor ?? null,
      updatedBy: normalizedActor ?? null,
      createdAt: this.pickString(options?.createdAt) ?? now,
      updatedAt: now,
      archived: false
    };
  }

  private normalizeDetailsRecord(
    document: MongoCustomTournamentDocument
  ): Record<string, unknown> | undefined {
    // Conditional writes compare against the original MongoDB document.
    const details = { ...this.toRecord(document.details) };
    const sourceSnapshot = this.toRecord(document.sourceTournamentSnapshot);
    if (sourceSnapshot) {
      details.sourceTournamentSnapshot = sourceSnapshot;
    }
    return Object.keys(details).length > 0 ? details : undefined;
  }

  private async restoreExistingTournamentDocument(
    collection: Collection<MongoCustomTournamentDocument>,
    existing: MongoCustomTournamentDocument,
    mutation: CreateCustomTournamentMutation
  ): Promise<CustomTournament> {
    const existingId =
      this.pickString(existing.id) ?? this.readObjectId(existing._id) ?? new ObjectId().toHexString();
    const payload = await this.buildCreateDocument(mutation, {
      id: existingId,
      slug: this.pickString(existing.slug) ?? mutation.slug ?? mutation.name ?? existingId,
      createdAt: this.pickString(existing.createdAt)
    });

    // Only an empty, unrestricted shell can be restored automatically. A malformed existing
    // tournament must not lose its saved rule or roster through a repeated import.
    const changed = await collection.updateOne({ ...this.buildDocumentFilter(existing),
      accessLevels: { $eq: [] }, participants: { $eq: [] }, waitlist: { $eq: [] },
      'details.booking.pendingJoinPayments.0': { $exists: false },
      $expr: { $eq: ['$$ROOT', { $literal: existing }] },
      localParticipationOperations: { $exists: false }, tournamentOrganizerV1: { $exists: false }, tournamentChatV1: { $exists: false }, tournamentChatReadV1: { $exists: false } }, {
      $set: payload
    });
    if (changed.matchedCount !== 1) throw new ConflictException({ code: 'TOURNAMENT_LOCAL_OWNER_REQUIRED' });

    const restored = this.toCustomTournament({
      ...existing,
      ...payload
    });
    if (!restored) {
      throw new InternalServerErrorException('Failed to restore custom tournament');
    }
    return restored;
  }

  private async recoverCustomTournamentCreateConflict(
    collection: Collection<MongoCustomTournamentDocument>,
    mutation: CreateCustomTournamentMutation,
    error: unknown
  ): Promise<CustomTournament | null> {
    if (!this.isDuplicateKeyError(error)) {
      return null;
    }

    const sourceTournamentId = this.pickString(mutation.sourceTournamentId);
    if (sourceTournamentId) {
      const existing = (await collection.findOne({
        sourceTournamentId
      } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
      if (existing) {
        const existingTournament = this.toCustomTournament(existing);
        return existingTournament
          ? existingTournament
          : this.restoreExistingTournamentDocument(collection, existing, mutation);
      }
    }

    return null;
  }

  private normalizeParticipants(
    value: unknown,
    defaultStatus: 'REGISTERED' | 'WAITLIST'
  ): TournamentParticipant[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const participants: TournamentParticipant[] = [];
    value.forEach((entry) => {
      const record = this.toRecord(entry);
      if (!record) {
        return;
      }

      const name = this.pickString(record.name);
      if (!name) {
        return;
      }

      const normalizedPhone = this.normalizePhone(record.phone);
      participants.push({
        id: this.pickString(record.id) ?? undefined,
        name,
        phone: normalizedPhone ?? undefined,
        levelLabel: this.pickString(record.levelLabel) ?? undefined,
        avatarUrl: this.pickNullableString(record.avatarUrl) ?? this.pickNullableString(record.photo),
        gender: this.normalizeGender(record.gender),
        paymentStatus: this.normalizePaymentStatus(record.paymentStatus),
        status: this.normalizeParticipantStatus(record.status) ?? defaultStatus,
        waitlistReason: this.normalizeWaitlistReason(record.waitlistReason) ?? undefined,
        registeredAt: this.pickString(record.registeredAt) ?? undefined,
        paidAt: this.pickString(record.paidAt) ?? undefined,
        notes: this.pickString(record.notes) ?? undefined
      });
    });

    return participants;
  }

  private normalizeSkin(value: unknown): TournamentSkin {
    const record = this.toRecord(value);
    if (!record) {
      return {};
    }

    return {
      title: this.pickString(record.title) ?? undefined,
      subtitle: this.pickString(record.subtitle) ?? undefined,
      description: this.pickString(record.description) ?? undefined,
      imageUrl: this.pickNullableString(record.imageUrl),
      ctaLabel: this.pickString(record.ctaLabel) ?? undefined,
      priceLabel: this.pickString(record.priceLabel) ?? undefined,
      badgeLabel: this.pickString(record.badgeLabel) ?? undefined,
      tags: this.normalizeStringArray(record.tags)
    };
  }

  private normalizePricePopover(value: unknown): TournamentPricePopover | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const triggerLabel = this.pickString(record.triggerLabel);
    const rows = this.normalizePricePopoverRows(record.rows);
    if (!triggerLabel && rows.length === 0) {
      return null;
    }

    return {
      triggerLabel: triggerLabel ?? rows[0]?.value ?? '—',
      rows
    };
  }

  private normalizePricePopoverRows(value: unknown): TournamentPricePopover['rows'] {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((entry, index) => this.normalizePricePopoverRow(entry, index))
      .filter((entry): entry is TournamentPricePopover['rows'][number] => Boolean(entry));
  }

  private normalizePricePopoverRow(
    value: unknown,
    index: number
  ): TournamentPricePopover['rows'][number] | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const label = this.pickString(record.label);
    const rowValue = this.pickString(record.value);
    if (!label || !rowValue) {
      return null;
    }

    return {
      id: this.pickString(record.id) ?? `price-row-${index + 1}`,
      label,
      value: rowValue
    };
  }

  private normalizeSummerSubscriptionOffer(
    value: unknown
  ): TournamentSummerSubscriptionOffer | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const id = this.pickString(record.id);
    const label = this.pickString(record.label);
    const offerValue = this.pickString(record.value);
    if (!id || !label || !offerValue) {
      return null;
    }

    return {
      id,
      label,
      value: offerValue
    };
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

  private normalizeMechanics(value: unknown): TournamentMechanics {
    const record = this.toRecord(value);
    const config = this.normalizeMechanicsConfig(record?.config);
    const normalizedHistory = this.normalizeMechanicsHistory(record?.history);
    const normalizedNotes = this.pickString(record?.notes) ?? undefined;
    const normalizedEnabled = record?.enabled === false ? false : true;

    return {
      enabled: normalizedEnabled,
      config,
      history: normalizedHistory,
      notes: normalizedNotes,
      raw: this.normalizeMechanicsRaw(record, {
        enabled: normalizedEnabled,
        config,
        history: normalizedHistory,
        notes: normalizedNotes
      })
    };
  }

  private normalizeMechanicsRaw(
    record: Record<string, unknown> | null,
    normalized: {
      enabled: boolean;
      config: AmericanoGeneratorConfig;
      history?: AmericanoHistoricalRound[];
      notes?: string;
    }
  ): Record<string, unknown> | undefined {
    if (!record) {
      return undefined;
    }

    const source = this.toRecord(record.raw) ?? record;
    const payload: Record<string, unknown> = {};

    Object.entries(source).forEach(([key, value]) => {
      if (key === 'raw') {
        return;
      }
      payload[key] = value;
    });

    payload.enabled = normalized.enabled;
    payload.config = normalized.config;
    if (normalized.history !== undefined) {
      payload.history = normalized.history;
    } else {
      delete payload.history;
    }
    if (normalized.notes !== undefined) {
      payload.notes = normalized.notes;
    } else {
      delete payload.notes;
    }

    return Object.keys(payload).length > 0 ? payload : undefined;
  }

  private normalizeMechanicsConfig(value: unknown): AmericanoGeneratorConfig {
    const record = this.toRecord(value);

    return {
      mode: this.normalizeMechanicsMode(record?.mode),
      rounds: this.pickOptionalInteger(record?.rounds, 1),
      courts: this.pickOptionalInteger(record?.courts, 1),
      useRatings: record?.useRatings === false ? false : true,
      firstRoundSeeding: this.normalizeFirstRoundSeeding(record?.firstRoundSeeding),
      roundExactThreshold: this.pickOptionalInteger(record?.roundExactThreshold, 0) ?? 12,
      balanceOutlierThreshold: this.pickOptionalNumber(record?.balanceOutlierThreshold, 0) ?? 1.1,
      balanceOutlierWeight: this.pickOptionalNumber(record?.balanceOutlierWeight, 0) ?? 120,
      strictPartnerUniqueness: this.normalizeStrictness(record?.strictPartnerUniqueness, 'high'),
      strictBalance: this.normalizeStrictness(record?.strictBalance, 'medium'),
      avoidRepeatOpponents: record?.avoidRepeatOpponents === false ? false : true,
      avoidRepeatPartners: record?.avoidRepeatPartners === false ? false : true,
      distributeByesEvenly: record?.distributeByesEvenly === false ? false : true,
      historyDepth: this.pickOptionalInteger(record?.historyDepth, 0) ?? 0,
      localSearchIterations: this.pickOptionalInteger(record?.localSearchIterations, 1) ?? 6,
      pairingExactThreshold: this.pickOptionalInteger(record?.pairingExactThreshold, 8) ?? 16,
      matchExactThreshold: this.pickOptionalInteger(record?.matchExactThreshold, 4) ?? 12,
      weights: this.normalizeMechanicsWeights(record?.weights)
    };
  }

  private normalizeMechanicsWeights(
    value: unknown
  ): Partial<AmericanoPenaltyWeights> {
    const record = this.toRecord(value);

    return {
      partnerRepeat:
        this.pickOptionalNumber(record?.partnerRepeat, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.partnerRepeat,
      partnerImmediateRepeat:
        this.pickOptionalNumber(record?.partnerImmediateRepeat, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.partnerImmediateRepeat,
      opponentRepeat:
        this.pickOptionalNumber(record?.opponentRepeat, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.opponentRepeat,
      opponentRecentRepeat:
        this.pickOptionalNumber(record?.opponentRecentRepeat, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.opponentRecentRepeat,
      balance:
        this.pickOptionalNumber(record?.balance, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.balance,
      unevenBye:
        this.pickOptionalNumber(record?.unevenBye, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.unevenBye,
      consecutiveBye:
        this.pickOptionalNumber(record?.consecutiveBye, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.consecutiveBye,
      pairInternalImbalance:
        this.pickOptionalNumber(record?.pairInternalImbalance, 0)
        ?? DEFAULT_TOURNAMENT_MECHANICS_WEIGHTS.pairInternalImbalance
    };
  }

  private normalizeMechanicsHistory(value: unknown): AmericanoHistoricalRound[] | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }

    const rounds = value
      .map((entry) => this.normalizeMechanicsHistoryRound(entry))
      .filter((entry): entry is AmericanoHistoricalRound => entry !== null);

    return rounds.length > 0 ? rounds : undefined;
  }

  private normalizeMechanicsHistoryRound(value: unknown): AmericanoHistoricalRound | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const matches = Array.isArray(record.matches)
      ? record.matches
          .map((entry) => this.normalizeMechanicsHistoryMatch(entry))
          .filter((entry): entry is AmericanoHistoricalMatch => entry !== null)
      : [];

    if (matches.length === 0) {
      return null;
    }

    return {
      roundNumber: this.pickOptionalInteger(record.roundNumber, 1) ?? undefined,
      matches,
      byes: this.normalizeStringArray(record.byes)
    };
  }

  private normalizeMechanicsHistoryMatch(value: unknown): AmericanoHistoricalMatch | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const team1 = this.normalizeMechanicsPair(record.team1);
    const team2 = this.normalizeMechanicsPair(record.team2);
    if (!team1 || !team2) {
      return null;
    }

    return {
      team1,
      team2
    };
  }

  private normalizeMechanicsPair(value: unknown): [string, string] | null {
    if (!Array.isArray(value) || value.length !== 2) {
      return null;
    }

    const left = this.pickString(value[0]);
    const right = this.pickString(value[1]);
    if (!left || !right) {
      return null;
    }

    return [left, right];
  }

  private normalizeActor(value: unknown): TournamentActor | undefined {
    const record = this.toRecord(value);
    if (!record) {
      return undefined;
    }

    const id = this.pickString(record.id);
    const login = this.pickString(record.login);
    const name = this.pickString(record.name);
    if (!id && !login && !name) {
      return undefined;
    }

    return {
      id: id ?? undefined,
      login: login ?? undefined,
      name: name ?? undefined
    };
  }

  private toActorRecord(actor: TournamentActor | undefined, fallbackTime: string) {
    const normalized = this.normalizeActor(actor);
    if (!normalized) {
      return undefined;
    }

    return {
      ...(normalized.id ? { id: normalized.id } : {}),
      ...(normalized.login ? { login: normalized.login } : {}),
      ...(normalized.name ? { name: normalized.name } : {}),
      at: fallbackTime
    };
  }

  private normalizeStatusAudit(value: unknown): TournamentStatusAudit | undefined {
    const record = this.toRecord(value);
    if (!record) {
      return undefined;
    }

    const history = Array.isArray(record.history)
      ? record.history
          .map((entry) => this.normalizeStatusAuditEntry(entry))
          .filter((entry): entry is TournamentStatusAuditEntry => entry !== undefined)
      : [];
    const normalized: TournamentStatusAudit = {
      lastChange: this.normalizeStatusAuditEntry(record.lastChange),
      history: history.length > 0 ? history.slice(0, 60) : undefined,
      canceledAt: this.pickString(record.canceledAt) ?? undefined,
      canceledBy: this.normalizeActor(record.canceledBy),
      cancelReason: this.pickString(record.cancelReason) ?? undefined,
      autoCanceledAt: this.pickString(record.autoCanceledAt) ?? undefined,
      autoCancelReason: this.pickString(record.autoCancelReason) ?? undefined,
      autoCancelSource: this.pickString(record.autoCancelSource) ?? undefined
    };
    if (!normalized.lastChange && history.length > 0) {
      normalized.lastChange = history[0];
    }

    if (
      !normalized.lastChange &&
      !normalized.history &&
      !normalized.canceledAt &&
      !normalized.canceledBy &&
      !normalized.cancelReason &&
      !normalized.autoCanceledAt &&
      !normalized.autoCancelReason &&
      !normalized.autoCancelSource
    ) {
      return undefined;
    }

    return normalized;
  }

  private normalizeStatusAuditEntry(value: unknown): TournamentStatusAuditEntry | undefined {
    const record = this.toRecord(value);
    if (!record) {
      return undefined;
    }

    const at = this.pickString(record.at);
    const toStatus = this.normalizeStatusToken(record.toStatus);
    if (!at || !toStatus) {
      return undefined;
    }

    const fromStatus = this.normalizeStatusToken(record.fromStatus) ?? undefined;
    return {
      at,
      ...(fromStatus ? { fromStatus } : {}),
      toStatus,
      reason: this.pickString(record.reason) ?? undefined,
      actor: this.normalizeActor(record.actor),
      source: this.pickString(record.source) ?? undefined,
      ...(record.auto === true ? { auto: true } : {})
    };
  }

  private buildStatusAuditTrail(input: {
    previous?: TournamentStatusAudit;
    at: string;
    fromStatus?: TournamentStatus;
    toStatus: TournamentStatus;
    reason?: string;
    actor?: TournamentActor;
    source?: string;
    auto?: boolean;
  }): TournamentStatusAudit {
    const previous = input.previous;
    const entry: TournamentStatusAuditEntry = {
      at: input.at,
      ...(input.fromStatus ? { fromStatus: input.fromStatus } : {}),
      toStatus: input.toStatus,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.actor ? { actor: this.normalizeActor(input.actor) } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(input.auto === true ? { auto: true } : {})
    };
    const history = [entry, ...(previous?.history ?? [])].slice(0, 60);
    const next: TournamentStatusAudit = {
      ...(previous ?? {}),
      lastChange: entry,
      history
    };

    if (input.toStatus === TournamentStatus.CANCELED) {
      next.canceledAt = input.at;
      if (input.actor) {
        next.canceledBy = this.normalizeActor(input.actor);
      }
      if (input.reason) {
        next.cancelReason = input.reason;
      }
      if (input.auto === true) {
        next.autoCanceledAt = input.at;
        if (input.reason) {
          next.autoCancelReason = input.reason;
        }
        if (input.source) {
          next.autoCancelSource = input.source;
        }
      }
    }

    return next;
  }

  private normalizeStatusToken(value: unknown): TournamentStatus | null {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (
      normalized === TournamentStatus.PLANNED ||
      normalized === TournamentStatus.REGISTRATION ||
      normalized === TournamentStatus.RUNNING ||
      normalized === TournamentStatus.FINISHED ||
      normalized === TournamentStatus.CANCELED ||
      normalized === TournamentStatus.UNKNOWN
    ) {
      return normalized;
    }
    return null;
  }

  private normalizeChangeLog(value: unknown): TournamentChangeLogEntry[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((entry, index) => this.normalizeChangeLogEntry(entry, index))
      .filter((entry): entry is TournamentChangeLogEntry => entry !== null)
      .slice(0, MAX_TOURNAMENT_CHANGE_LOG_ENTRIES);
  }

  private normalizeChangeLogEntry(
    value: unknown,
    index: number
  ): TournamentChangeLogEntry | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const summary = this.pickString(record.summary);
    if (!summary) {
      return null;
    }

    const changes = Array.isArray(record.changes)
      ? record.changes
          .map((entry) => this.normalizeChangeLogField(entry))
          .filter((entry): entry is TournamentChangeLogField => entry !== null)
      : [];

    return {
      id: this.pickString(record.id) ?? `change-${index + 1}`,
      action: this.normalizeChangeAction(record.action),
      scope: this.normalizeChangeScope(record.scope),
      summary,
      actor: this.normalizeActor(record.actor),
      at: this.pickString(record.at) ?? new Date(0).toISOString(),
      changes
    };
  }

  private normalizeChangeLogField(value: unknown): TournamentChangeLogField | null {
    const record = this.toRecord(value);
    if (!record) {
      return null;
    }

    const field = this.pickString(record.field);
    const label = this.pickString(record.label);
    if (!field || !label) {
      return null;
    }

    return {
      field,
      label,
      before: this.pickString(record.before) ?? undefined,
      after: this.pickString(record.after) ?? undefined
    };
  }

  private buildCreateChangeLogEntry(
    tournamentId: string,
    at: string,
    actor: Record<string, unknown>,
    mechanics?: unknown
  ): TournamentChangeLogEntry {
    const createdMechanics = this.normalizeMechanics(mechanics);

    return {
      id: `${tournamentId}:create:${at}`,
      action: 'CREATE',
      scope: 'TOURNAMENT',
      summary: 'Создана карточка турнира',
      actor: this.normalizeActor(actor),
      at,
      changes: [
        {
          field: 'mechanics.enabled',
          label: 'Механика включена',
          after: createdMechanics.enabled ? 'Да' : 'Нет'
        },
        {
          field: 'mechanics.config.mode',
          label: 'Механика: режим',
          after: createdMechanics.config.mode
        }
      ]
    };
  }

  private buildUpdateChangeLogEntry(
    tournamentId: string,
    at: string,
    actor: Record<string, unknown>,
    beforeDocument: MongoCustomTournamentDocument,
    afterDocument: MongoCustomTournamentDocument
  ): TournamentChangeLogEntry | null {
    const beforeTournament = this.toCustomTournament(beforeDocument);
    const afterTournament = this.toCustomTournament(afterDocument);
    if (!beforeTournament || !afterTournament) {
      return null;
    }

    const changes = this.collectTournamentChanges(beforeTournament, afterTournament);
    if (changes.length === 0) {
      return null;
    }

    const mechanicsChanges = changes.filter((change) => change.field.indexOf('mechanics.') === 0);
    const scope = mechanicsChanges.length === changes.length ? 'MECHANICS' : 'TOURNAMENT';

    return {
      id: `${tournamentId}:update:${at}`,
      action: 'UPDATE',
      scope,
      summary:
        scope === 'MECHANICS'
          ? 'Обновлена турнирная механика'
          : 'Обновлены параметры турнира',
      actor: this.normalizeActor(actor),
      at,
      changes
    };
  }

  private collectTournamentChanges(
    beforeTournament: CustomTournament,
    afterTournament: CustomTournament
  ): TournamentChangeLogField[] {
    const changes: TournamentChangeLogField[] = [];
    const pushChange = (
      field: string,
      label: string,
      beforeValue: string | undefined,
      afterValue: string | undefined
    ) => {
      const normalizedBefore = beforeValue ?? '';
      const normalizedAfter = afterValue ?? '';
      if (normalizedBefore === normalizedAfter) {
        return;
      }
      changes.push({
        field,
        label,
        ...(beforeValue !== undefined ? { before: beforeValue } : {}),
        ...(afterValue !== undefined ? { after: afterValue } : {})
      });
    };

    pushChange('name', 'Название', beforeTournament.name, afterTournament.name);
    pushChange('status', 'Статус', beforeTournament.status, afterTournament.status);
    pushChange(
      'startsAt',
      'Дата и время старта',
      this.formatAuditDate(beforeTournament.startsAt),
      this.formatAuditDate(afterTournament.startsAt)
    );
    pushChange(
      'endsAt',
      'Дата и время конца',
      this.formatAuditDate(beforeTournament.endsAt),
      this.formatAuditDate(afterTournament.endsAt)
    );
    pushChange(
      'tournamentType',
      'Формат турнира',
      beforeTournament.tournamentType,
      afterTournament.tournamentType
    );
    pushChange(
      'isPublic',
      'Видимость в расписании',
      beforeTournament.isPublic === false ? 'Закрытый' : 'Публичный',
      afterTournament.isPublic === false ? 'Закрытый' : 'Публичный'
    );
    pushChange(
      'accessLevels',
      'Уровни участников',
      this.formatAuditList(beforeTournament.accessLevels),
      this.formatAuditList(afterTournament.accessLevels)
    );
    pushChange(
      'levelTolerance',
      'Допуск по уровню ±',
      this.formatAuditLevelTolerance(beforeTournament.levelTolerance),
      this.formatAuditLevelTolerance(afterTournament.levelTolerance)
    );
    pushChange(
      'levelEffectiveRange',
      'Фактический диапазон записи',
      this.formatAuditLevelRange(beforeTournament),
      this.formatAuditLevelRange(afterTournament)
    );
    pushChange('gender', 'Пол', beforeTournament.gender, afterTournament.gender);
    pushChange(
      'maxPlayers',
      'Макс. участников',
      this.formatAuditNumber(beforeTournament.maxPlayers),
      this.formatAuditNumber(afterTournament.maxPlayers)
    );
    pushChange(
      'allowedManagerPhones',
      'Телефоны доступа к механике',
      this.formatAuditList(beforeTournament.allowedManagerPhones),
      this.formatAuditList(afterTournament.allowedManagerPhones)
    );
    pushChange(
      'publicationCommunityIds',
      'Публикация в сообщества',
      this.formatAuditList(beforeTournament.publicationCommunityIds),
      this.formatAuditList(afterTournament.publicationCommunityIds)
    );
    pushChange('slug', 'Slug', beforeTournament.slug, afterTournament.slug);
    pushChange('studioName', 'Клуб', beforeTournament.studioName, afterTournament.studioName);
    pushChange('trainerName', 'Тренер', beforeTournament.trainerName, afterTournament.trainerName);
    pushChange(
      'participantsCount',
      'Участники',
      this.formatAuditNumber(beforeTournament.participants?.length),
      this.formatAuditNumber(afterTournament.participants?.length)
    );
    pushChange(
      'waitlistCount',
      'Лист ожидания',
      this.formatAuditNumber(beforeTournament.waitlist?.length),
      this.formatAuditNumber(afterTournament.waitlist?.length)
    );
    const beforeStatusAudit = this.normalizeStatusAudit(
      this.toRecord(beforeTournament.details)?.statusAudit
    );
    const afterStatusAudit = this.normalizeStatusAudit(
      this.toRecord(afterTournament.details)?.statusAudit
    );
    pushChange(
      'statusAudit.lastChange.at',
      'Статус изменён',
      this.formatAuditDate(beforeStatusAudit?.lastChange?.at),
      this.formatAuditDate(afterStatusAudit?.lastChange?.at)
    );
    pushChange(
      'statusAudit.lastChange.actor',
      'Кто изменил статус',
      this.formatAuditActor(beforeStatusAudit?.lastChange?.actor),
      this.formatAuditActor(afterStatusAudit?.lastChange?.actor)
    );
    pushChange(
      'statusAudit.lastChange.reason',
      'Причина смены статуса',
      beforeStatusAudit?.lastChange?.reason,
      afterStatusAudit?.lastChange?.reason
    );
    pushChange(
      'statusAudit.canceledAt',
      'Отменён: дата и время',
      this.formatAuditDate(beforeStatusAudit?.canceledAt),
      this.formatAuditDate(afterStatusAudit?.canceledAt)
    );
    pushChange(
      'statusAudit.canceledBy',
      'Отменён: кем',
      this.formatAuditActor(beforeStatusAudit?.canceledBy),
      this.formatAuditActor(afterStatusAudit?.canceledBy)
    );
    pushChange(
      'statusAudit.cancelReason',
      'Отменён: причина',
      beforeStatusAudit?.cancelReason,
      afterStatusAudit?.cancelReason
    );
    pushChange(
      'statusAudit.autoCanceledAt',
      'Автоотмена: дата и время',
      this.formatAuditDate(beforeStatusAudit?.autoCanceledAt),
      this.formatAuditDate(afterStatusAudit?.autoCanceledAt)
    );
    pushChange(
      'statusAudit.autoCancelReason',
      'Автоотмена: причина',
      beforeStatusAudit?.autoCancelReason,
      afterStatusAudit?.autoCancelReason
    );
    pushChange(
      'statusAudit.autoCancelSource',
      'Автоотмена: источник',
      beforeStatusAudit?.autoCancelSource,
      afterStatusAudit?.autoCancelSource
    );
    pushChange(
      'skin.title',
      'Skin: заголовок',
      beforeTournament.skin.title,
      afterTournament.skin.title
    );
    pushChange(
      'skin.subtitle',
      'Skin: подзаголовок',
      beforeTournament.skin.subtitle,
      afterTournament.skin.subtitle
    );
    pushChange(
      'skin.description',
      'Skin: описание',
      beforeTournament.skin.description,
      afterTournament.skin.description
    );
    pushChange(
      'skin.imageUrl',
      'Skin: image URL',
      beforeTournament.skin.imageUrl ?? undefined,
      afterTournament.skin.imageUrl ?? undefined
    );
    pushChange(
      'skin.ctaLabel',
      'Skin: CTA',
      beforeTournament.skin.ctaLabel,
      afterTournament.skin.ctaLabel
    );
    pushChange(
      'skin.priceLabel',
      'Skin: стоимость',
      beforeTournament.skin.priceLabel,
      afterTournament.skin.priceLabel
    );
    pushChange(
      'skin.badgeLabel',
      'Skin: badge',
      beforeTournament.skin.badgeLabel,
      afterTournament.skin.badgeLabel
    );
    pushChange(
      'skin.tags',
      'Skin: теги',
      this.formatAuditList(beforeTournament.skin.tags),
      this.formatAuditList(afterTournament.skin.tags)
    );

    const beforeMechanics = this.normalizeMechanics(beforeTournament.mechanics);
    const afterMechanics = this.normalizeMechanics(afterTournament.mechanics);
    pushChange(
      'mechanics.enabled',
      'Механика включена',
      beforeMechanics.enabled ? 'Да' : 'Нет',
      afterMechanics.enabled ? 'Да' : 'Нет'
    );
    pushChange(
      'mechanics.notes',
      'Механика: заметки',
      beforeMechanics.notes,
      afterMechanics.notes
    );
    pushChange(
      'mechanics.history',
      'Механика: история раундов',
      this.formatAuditNumber(beforeMechanics.history?.length),
      this.formatAuditNumber(afterMechanics.history?.length)
    );

    const mechanicsFieldMap: Array<{ key: keyof AmericanoGeneratorConfig; label: string }> = [
      { key: 'mode', label: 'Механика: режим' },
      { key: 'rounds', label: 'Механика: раунды' },
      { key: 'courts', label: 'Механика: корты' },
      { key: 'useRatings', label: 'Механика: учитывать рейтинг' },
      { key: 'firstRoundSeeding', label: 'Механика: стартовый посев' },
      { key: 'roundExactThreshold', label: 'Механика: точный перебор раунда' },
      { key: 'balanceOutlierThreshold', label: 'Механика: порог плохого матча' },
      { key: 'balanceOutlierWeight', label: 'Механика: штраф за плохой матч' },
      { key: 'strictPartnerUniqueness', label: 'Механика: строгость по партнёрам' },
      { key: 'strictBalance', label: 'Механика: строгость по балансу' },
      { key: 'avoidRepeatOpponents', label: 'Механика: избегать повторов соперников' },
      { key: 'avoidRepeatPartners', label: 'Механика: избегать повторов партнёров' },
      { key: 'distributeByesEvenly', label: 'Механика: распределять bye равномерно' },
      { key: 'historyDepth', label: 'Механика: глубина истории' },
      { key: 'localSearchIterations', label: 'Механика: итерации локального поиска' },
      { key: 'pairingExactThreshold', label: 'Механика: exact threshold по парам' },
      { key: 'matchExactThreshold', label: 'Механика: exact threshold по матчам' }
    ];

    mechanicsFieldMap.forEach((descriptor) => {
      pushChange(
        'mechanics.config.' + String(descriptor.key),
        descriptor.label,
        this.formatAuditValue(beforeMechanics.config[descriptor.key]),
        this.formatAuditValue(afterMechanics.config[descriptor.key])
      );
    });

    const weightLabels: Record<keyof AmericanoPenaltyWeights, string> = {
      partnerRepeat: 'Вес: повтор партнёров',
      partnerImmediateRepeat: 'Вес: подряд тот же партнёр',
      opponentRepeat: 'Вес: повтор соперников',
      opponentRecentRepeat: 'Вес: недавний повтор соперников',
      balance: 'Вес: баланс матча',
      unevenBye: 'Вес: неравномерный bye',
      consecutiveBye: 'Вес: подряд bye',
      pairInternalImbalance: 'Вес: дисбаланс внутри пары'
    };
    (
      Object.keys(weightLabels) as Array<keyof AmericanoPenaltyWeights>
    ).forEach((key) => {
      pushChange(
        'mechanics.config.weights.' + String(key),
        weightLabels[key],
        this.formatAuditValue(beforeMechanics.config.weights?.[key]),
        this.formatAuditValue(afterMechanics.config.weights?.[key])
      );
    });

    return changes.slice(0, 24);
  }

  private formatAuditDate(value?: string): string | undefined {
    const normalized = this.pickString(value);
    if (!normalized) {
      return undefined;
    }

    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? normalized : parsed.toISOString();
  }

  private formatAuditList(values?: string[]): string | undefined {
    return Array.isArray(values) && values.length > 0 ? values.join(', ') : undefined;
  }

  private formatAuditNumber(value?: number): string | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
  }

  private formatAuditValue(value: unknown): string | undefined {
    if (typeof value === 'boolean') {
      return value ? 'Да' : 'Нет';
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    if (Array.isArray(value)) {
      const normalized = value
        .map((entry) => this.pickString(entry))
        .filter((entry): entry is string => Boolean(entry));
      return normalized.length > 0 ? normalized.join(', ') : undefined;
    }
    return this.pickString(value);
  }

  private formatAuditActor(actor?: TournamentActor): string | undefined {
    const normalized = this.normalizeActor(actor);
    if (!normalized) {
      return undefined;
    }

    return (
      normalized.name
      ?? normalized.login
      ?? normalized.id
      ?? undefined
    );
  }

  private normalizeChangeAction(value: unknown): 'CREATE' | 'UPDATE' {
    return String(value ?? '').trim().toUpperCase() === 'CREATE' ? 'CREATE' : 'UPDATE';
  }

  private normalizeChangeScope(value: unknown): 'TOURNAMENT' | 'MECHANICS' {
    return String(value ?? '').trim().toUpperCase() === 'MECHANICS'
      ? 'MECHANICS'
      : 'TOURNAMENT';
  }

  private normalizeMechanicsMode(value: unknown): AmericanoGeneratorConfig['mode'] {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (
      normalized === 'full_americano' ||
      normalized === 'short_americano' ||
      normalized === 'competitive_americano' ||
      normalized === 'dynamic_americano' ||
      normalized === 'team_americano' ||
      normalized === 'team_mexicano' ||
      normalized === 'flex_americano' ||
      normalized === 'round_robin'
    ) {
      return normalized;
    }
    return 'short_americano';
  }

  private normalizeFirstRoundSeeding(
    value: unknown
  ): AmericanoGeneratorConfig['firstRoundSeeding'] {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (normalized === 'off' || normalized === 'rating_quartets' || normalized === 'auto') {
      return normalized;
    }
    return 'auto';
  }

  private normalizeStrictness(
    value: unknown,
    fallback: AmericanoGeneratorConfig['strictBalance']
  ): AmericanoGeneratorConfig['strictBalance'] {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (normalized === 'high' || normalized === 'medium' || normalized === 'low') {
      return normalized;
    }
    return fallback;
  }

  private normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((item) => this.pickString(item))
      .filter((item): item is string => Boolean(item));
  }

  private validateLevelTolerance(value: unknown): number {
    try {
      return normalizeLevelToleranceInput(value);
    } catch (error) {
      throw new BadRequestException({ code: 'TOURNAMENT_LEVEL_TOLERANCE_INVALID',
        message: error instanceof Error ? error.message : 'levelTolerance is invalid' });
    }
  }

  private formatAuditLevelTolerance(value: unknown): string {
    const tolerance = readStoredLevelTolerance(value);
    return tolerance === 'INVALID' ? 'некорректно' : `±${tolerance.toFixed(2).replace('.', ',')}`;
  }

  private formatAuditLevelRange(tournament: { id?: unknown; accessLevels?: unknown; levelTolerance?: unknown }): string {
    const view = describeTournamentLevelRule({ id: String(tournament.id ?? ''), accessLevels: tournament.accessLevels,
      levelTolerance: tournament.levelTolerance }, 'ENFORCE');
    if (view.ruleKind === 'NONE') return 'без ограничения';
    if (view.ruleKind === 'INVALID') return 'некорректно';
    if (view.ruleKind === 'CATEGORIES') return (view.allowedGrades ?? []).join(', ');
    return view.effectiveRange ? formatTournamentLevelRange(view.effectiveRange) : '—';
  }

  private normalizeLevels(value: unknown): string[] {
    return Array.from(
      new Set(
        this.normalizeStringArray(value).map((item) =>
          item
            .trim()
            .toUpperCase()
            .replace(/\s+/g, ' ')
        )
      )
    );
  }

  private normalizeCommunityIds(value: unknown): string[] {
    return Array.from(
      new Set(
        this.normalizeStringArray(value).map((item) => item.trim()).filter(Boolean)
      )
    );
  }

  private normalizePhoneList(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }

    const phones = new Set<string>();
    value.forEach((item) => {
      const normalized = this.normalizePhone(item);
      if (normalized) {
        phones.add(normalized);
      }
    });
    return Array.from(phones.values());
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

  private normalizeGender(value: unknown): TournamentGender {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (normalized === 'MALE' || normalized === 'FEMALE' || normalized === 'MIXED') {
      return normalized;
    }
    return 'MIXED';
  }

  private normalizeIsPublic(value: unknown): boolean {
    if (typeof value === 'boolean') {
      return value;
    }
    const normalized = String(value ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) {
      return true;
    }
    if (
      normalized === 'false' ||
      normalized === '0' ||
      normalized === 'no' ||
      normalized === 'off' ||
      normalized === 'closed' ||
      normalized === 'private'
    ) {
      return false;
    }
    return true;
  }

  private normalizePaymentStatus(value: unknown): TournamentPaymentStatus {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    return normalized === 'PAID' ? 'PAID' : 'UNPAID';
  }

  private normalizeParticipantStatus(
    value: unknown
  ): 'REGISTERED' | 'WAITLIST' | null {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (normalized === 'REGISTERED' || normalized === 'WAITLIST') {
      return normalized;
    }
    return null;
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

  private normalizeStatus(
    rawStatus: string | undefined,
    startsAt?: string,
    endsAt?: string
  ): TournamentStatus {
    const normalized = String(rawStatus ?? '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (
      normalized === TournamentStatus.PLANNED ||
      normalized === TournamentStatus.REGISTRATION ||
      normalized === TournamentStatus.RUNNING ||
      normalized === TournamentStatus.FINISHED ||
      normalized === TournamentStatus.CANCELED
    ) {
      return normalized;
    }

    const now = Date.now();
    const startsAtMs = Date.parse(startsAt ?? '');
    const endsAtMs = Date.parse(endsAt ?? '');
    if (Number.isFinite(startsAtMs) && startsAtMs > now) {
      return TournamentStatus.REGISTRATION;
    }
    if (
      Number.isFinite(startsAtMs) &&
      startsAtMs <= now &&
      (!Number.isFinite(endsAtMs) || endsAtMs >= now)
    ) {
      return TournamentStatus.RUNNING;
    }
    if (Number.isFinite(endsAtMs) && endsAtMs < now) {
      return TournamentStatus.FINISHED;
    }
    return TournamentStatus.UNKNOWN;
  }

  private buildIdFilter(id: string): Filter<MongoCustomTournamentDocument> {
    const cleaned = String(id ?? '').trim();
    if (!cleaned) {
      return { id: '__missing__' } as Filter<MongoCustomTournamentDocument>;
    }

    if (ObjectId.isValid(cleaned)) {
      return {
        $or: [{ id: cleaned }, { _id: new ObjectId(cleaned) }]
      } as Filter<MongoCustomTournamentDocument>;
    }

    return { id: cleaned } as Filter<MongoCustomTournamentDocument>;
  }

  private buildDocumentFilter(
    document: MongoCustomTournamentDocument
  ): Filter<MongoCustomTournamentDocument> {
    if (document._id instanceof ObjectId) {
      return { _id: document._id } as Filter<MongoCustomTournamentDocument>;
    }

    const id = this.pickString(document.id);
    if (id) {
      return this.buildIdFilter(id);
    }

    throw new InternalServerErrorException('Custom tournament document identity is missing');
  }

  private async ensureUniqueSlug(rawValue: string, excludeId?: string): Promise<string> {
    const collection = await this.collection();
    const baseSlug = this.slugify(rawValue) || 'tournament';
    let candidate = baseSlug;
    let suffix = 2;

    while (true) {
      const existing = (await collection.findOne({
        slug: candidate
      } as Filter<MongoCustomTournamentDocument>)) as MongoCustomTournamentDocument | null;
      const existingId = existing
        ? this.pickString(existing.id) ?? this.readObjectId(existing._id)
        : null;
      if (!existing || (excludeId && existingId === excludeId)) {
        return candidate;
      }
      candidate = `${baseSlug}-${suffix}`;
      suffix += 1;
    }
  }

  private slugify(value: string): string {
    return String(value ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9а-яё]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-+/g, '-');
  }

  private buildPublicUrl(slug: string, tournamentId?: string, startsAt?: string): string {
    const normalizedSlug = encodeURIComponent(this.slugify(slug) || String(slug ?? '').trim());
    const normalizedTournamentId = this.pickString(tournamentId);
    const normalizedDate = this.resolveTournamentDateParam(startsAt);
    const normalizedBase = String(this.publicBaseUrl || 'https://padlhub.ru/tournaments').trim();
    if (!normalizedBase) {
      const params: string[] = [];
      if (normalizedTournamentId) {
        params.push(`tournamentId=${encodeURIComponent(normalizedTournamentId)}`);
      }
      if (normalizedDate) {
        params.push(`date=${encodeURIComponent(normalizedDate)}`);
      }
      params.push(`slug=${normalizedSlug}`);
      return `https://padlhub.ru/tournaments?${params.join('&')}`;
    }

    const legacyApiPattern = /\/api\/tournaments\/public\/?$/i;
    if (legacyApiPattern.test(normalizedBase)) {
      return `${normalizedBase.replace(/\/+$/, '')}/${normalizedSlug}`;
    }

    try {
      const parsed = new URL(normalizedBase);
      if (normalizedTournamentId) {
        parsed.searchParams.set('tournamentId', normalizedTournamentId);
      }
      if (normalizedDate) {
        parsed.searchParams.set('date', normalizedDate);
      }
      parsed.searchParams.set('slug', decodeURIComponent(normalizedSlug));
      return parsed.toString();
    } catch {
      const [withoutHash, hash = ''] = normalizedBase.split('#', 2);
      const params: string[] = [];
      if (normalizedTournamentId) {
        params.push(`tournamentId=${encodeURIComponent(normalizedTournamentId)}`);
      }
      if (normalizedDate) {
        params.push(`date=${encodeURIComponent(normalizedDate)}`);
      }
      params.push(`slug=${normalizedSlug}`);
      const separator = withoutHash.includes('?') ? '&' : '?';
      return `${withoutHash}${separator}${params.join('&')}${hash ? `#${hash}` : ''}`;
    }
  }

  private resolveTournamentDateParam(value?: string): string | undefined {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
      return undefined;
    }

    const match = normalized.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match?.[1]) {
      return match[1];
    }

    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString().slice(0, 10);
  }

  private readEnv(name: string): string | undefined {
    const value = String(process.env[name] ?? '').trim();
    return value || undefined;
  }

  private pickString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private pickNullableString(value: unknown): string | null | undefined {
    if (value === null) {
      return null;
    }
    return this.pickString(value);
  }

  private pickPositiveInteger(value: unknown): number | undefined {
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value.trim())
          : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return undefined;
    }
    return Math.trunc(parsed);
  }

  private pickOptionalInteger(value: unknown, minValue: number): number | null | undefined {
    if (value === null) {
      return null;
    }

    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value.trim())
          : NaN;
    if (!Number.isFinite(parsed)) {
      return undefined;
    }
    if (parsed < minValue) {
      return minValue;
    }
    return Math.trunc(parsed);
  }

  private pickOptionalNumber(value: unknown, minValue: number): number | undefined {
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value.trim())
          : NaN;
    if (!Number.isFinite(parsed)) {
      return undefined;
    }
    return Math.max(minValue, parsed);
  }

  private toRecord(value: unknown): Record<string, unknown> | null {
    return this.isRecord(value) ? value : null;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isDuplicateKeyError(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      Number((error as { code?: unknown }).code) === 11000
    );
  }

  private readObjectId(value: unknown): string | undefined {
    if (value instanceof ObjectId) {
      return value.toHexString();
    }
    return undefined;
  }
}
