import type { TournamentLevelDecision, TournamentLevelRuleView } from './tournament-level-admission';
import {
  AmericanoGeneratorConfig,
  AmericanoHistoricalRound
} from './americano-schedule.types';

export enum TournamentStatus {
  PLANNED = 'PLANNED',
  REGISTRATION = 'REGISTRATION',
  RUNNING = 'RUNNING',
  FINISHED = 'FINISHED',
  CANCELED = 'CANCELED',
  UNKNOWN = 'UNKNOWN'
}

export type TournamentSource = 'LK_PADELHUB' | 'VIVA' | 'CUSTOM';
// Internal identity capability; symbols never enter public JSON. Only service-created identities are accepted.
export const TRUSTED_TOURNAMENT_CLIENT = Symbol('trusted-tournament-client');
export interface TournamentAdmissionRule { gender: TournamentGender; updatedAt: string; accessLevels?: string[]; levelTolerance?: number }
export interface TournamentGenderDecision extends TournamentAdmissionRule {
  playerGender: 'MALE' | 'FEMALE' | null; evaluatedAt: string;
}
export type TournamentGender = 'MALE' | 'FEMALE' | 'MIXED';
export type TournamentPaymentStatus = 'UNPAID' | 'PAID';
export type TournamentParticipantStatus = 'REGISTERED' | 'WAITLIST';
export type TournamentWaitlistReason = 'FULL' | 'LEVEL_MISMATCH' | 'MANUAL';
export type TournamentAccessCheckCode =
  | 'OK'
  | 'PLAYER_LEVEL_REQUIRED'
  | 'LEVEL_NOT_ALLOWED'
  | 'PHONE_REQUIRED'
  | 'TOURNAMENT_NOT_FOUND'
  | 'PLAYER_GENDER_REQUIRED'
  | 'GENDER_NOT_ALLOWED'
  | 'TOURNAMENT_SECURE_JOIN_REQUIRED'
  | 'TOURNAMENT_RULE_CHANGED'
  | 'PLAYER_LEVEL_UNKNOWN'
  | 'LEVEL_CHECK_UNAVAILABLE'
  | 'ACTIVITY_LEVEL_INVALID';

export interface TournamentParticipant {
  id?: string;
  /** Internal Viva booking identity. Omitted from public participant responses. */
  vivaBookingId?: string;
  name: string;
  phone?: string;
  levelLabel?: string;
  level?: string;
  ratingLabel?: string;
  rating?: string;
  avatarUrl?: string | null;
  avatar?: string | null;
  photo?: string | null;
  gender?: TournamentGender;
  paymentStatus?: TournamentPaymentStatus;
  status?: TournamentParticipantStatus;
  waitlistReason?: TournamentWaitlistReason;
  registeredAt?: string;
  paidAt?: string;
  notes?: string;
}

export interface TournamentMechanicsParticipant {
  id: string;
  vivaBookingId: string;
  name: string;
  spot?: number;
  avatarUrl?: string | null;
  levelLabel?: string;
  paymentStatus?: TournamentPaymentStatus;
  confirmationPending?: boolean;
}

export interface VivaTournamentMechanicsRoster {
  exerciseId: string;
  fetchedAt: string;
  participants: TournamentMechanicsParticipant[];
}

export interface TournamentMechanicsRosterView extends Omit<VivaTournamentMechanicsRoster, 'participants'> {
  participants: Array<Omit<TournamentMechanicsParticipant, 'vivaBookingId'> & { vivaBookingId?: string }>;
  refreshed?: boolean;
  retryAfterMs?: number;
}

export interface TournamentSkin {
  title?: string;
  subtitle?: string;
  description?: string;
  imageUrl?: string | null;
  ctaLabel?: string;
  priceLabel?: string;
  badgeLabel?: string;
  tags?: string[];
}

export interface TournamentPricePopoverRow {
  id: string;
  label: string;
  value: string;
}

export interface TournamentPricePopover {
  triggerLabel: string;
  rows: TournamentPricePopoverRow[];
}

export interface TournamentSummerSubscriptionOffer {
  id: string;
  label: string;
  value: string;
}

export type TournamentPricingSnapshotStatus = 'READY' | 'MISSING' | 'STALE';

export interface TournamentActor {
  id?: string;
  login?: string;
  name?: string;
}

export interface TournamentMechanics {
  enabled: boolean;
  config: AmericanoGeneratorConfig;
  history?: AmericanoHistoricalRound[];
  notes?: string;
  raw?: Record<string, unknown>;
}

export interface TournamentChangeLogField {
  field: string;
  label: string;
  before?: string;
  after?: string;
}

export interface TournamentChangeLogEntry {
  id: string;
  action: 'CREATE' | 'UPDATE';
  scope: 'TOURNAMENT' | 'MECHANICS';
  summary: string;
  actor?: TournamentActor;
  at: string;
  changes: TournamentChangeLogField[];
}

export interface TournamentStatusAuditEntry {
  at: string;
  fromStatus?: TournamentStatus;
  toStatus: TournamentStatus;
  reason?: string;
  actor?: TournamentActor;
  source?: string;
  auto?: boolean;
}

export interface TournamentStatusAudit {
  lastChange?: TournamentStatusAuditEntry;
  history?: TournamentStatusAuditEntry[];
  canceledAt?: string;
  canceledBy?: TournamentActor;
  cancelReason?: string;
  autoCanceledAt?: string;
  autoCancelReason?: string;
  autoCancelSource?: string;
}

export interface TournamentResultsSummary {
  totalGames: number;
  gamesWithResult: number;
  uniquePlayers: number;
  lastGameAt?: string;
}

export interface TournamentResultGameEntry {
  gameId: string;
  title: string;
  startsAt?: string;
  stationName?: string;
  courtName?: string;
  locationName?: string;
  participants: string[];
  result?: string;
  resultLines: string[];
  ratingDelta?: string;
  ratingDeltaLines: string[];
}

export interface TournamentResultMatchTeam {
  name: string;
  players: string[];
}

export interface TournamentResultMatchEntry {
  gameId: string;
  title: string;
  startsAt?: string;
  stationName?: string;
  courtName?: string;
  locationName?: string;
  teams: TournamentResultMatchTeam[];
  resultLines: string[];
  ratingDeltaLines: string[];
}

export interface TournamentResultStandingEntry {
  player: string;
  playedGames: number;
  wins: number;
  losses: number;
  scoredPoints: number;
  concededPoints: number;
  pointsDiff: number;
  totalDelta: number;
}

export interface TournamentResultsView {
  tournamentId: string;
  resolvedTournamentId: string;
  summary: TournamentResultsSummary;
  games: TournamentResultGameEntry[];
  matches: TournamentResultMatchEntry[];
  standings: TournamentResultStandingEntry[];
}

export interface Tournament {
  id: string;
  source: TournamentSource;
  name: string;
  status: TournamentStatus;
  rawStatus?: string;
  exerciseId?: string;
  gameId?: string;
  studioId?: string;
  studioName?: string;
  courtName?: string;
  locationName?: string;
  trainerId?: string;
  trainerName?: string;
  trainerAvatarUrl?: string | null;
  exerciseTypeId?: string;
  startsAt?: string;
  endsAt?: string;
  createdAt?: string;
  updatedAt?: string;
  details?: Record<string, unknown>;
  linkedCustomTournamentId?: string;
  sourceTournamentId?: string;
  slug?: string;
  publicUrl?: string;
  isPublic?: boolean;
  tournamentType?: string;
  format?: string;
  accessLevels?: string[];
  gender?: TournamentGender;
  maxPlayers?: number;
  participants?: TournamentParticipant[];
  participantsCount?: number;
  paidParticipantsCount?: number;
  waitlist?: TournamentParticipant[];
  waitlistCount?: number;
  allowedManagerPhones?: string[];
  publicationCommunityIds?: string[];
  skin?: TournamentSkin;
  pricePopover?: TournamentPricePopover;
  hasFriendlySubscriptionTag?: boolean;
  summerSubscriptionOffer?: TournamentSummerSubscriptionOffer;
  pricingSnapshotStatus?: TournamentPricingSnapshotStatus;
  pricingSnapshotUpdatedAt?: string;
  pricingSnapshotVersion?: number;
  mechanics?: TournamentMechanics;
  changeLog?: TournamentChangeLogEntry[];
  statusAudit?: TournamentStatusAudit;
  createdBy?: TournamentActor;
  updatedBy?: TournamentActor;
}

export interface TournamentAcceptedSubscriptionRule {
  id: string;
  label: string;
  description?: string;
  writeOffLabel?: string;
  compatibleTournamentTypes?: string[];
  compatibleAccessLevels?: string[];
}

export interface TournamentPurchaseOption {
  id: string;
  label: string;
  priceLabel: string;
  description?: string;
  productType?: 'SUBSCRIPTION' | 'ONE_TIME' | 'SERVICE';
  discountAmount?: number;
  baseAmount?: number;
}

export interface TournamentBookingConfig {
  enabled: boolean;
  required: boolean;
  acceptedSubscriptions: TournamentAcceptedSubscriptionRule[];
  purchaseOptions: TournamentPurchaseOption[];
  purchaseFlowUrl?: string;
  vivaWidgetId?: string;
  vivaExerciseId?: string;
  vivaStudioId?: string;
}

export interface CustomTournament extends Tournament {
  source: 'CUSTOM';
  slug: string;
  publicUrl: string;
  isPublic?: boolean;
  tournamentType: string;
  accessLevels: string[];
  /** Symmetric level tolerance ±; raw stored value (absent = 0, invalid fails closed). */
  levelTolerance?: unknown;
  gender: TournamentGender;
  maxPlayers: number;
  participants: TournamentParticipant[];
  /** Read-only display of active Viva bookings. Never submitted as a checkout roster. */
  mechanicsParticipants?: TournamentMechanicsRosterView['participants'];
  mechanicsRosterStale?: boolean;
  waitlist: TournamentParticipant[];
  allowedManagerPhones: string[];
  publicationCommunityIds?: string[];
  skin: TournamentSkin;
  mechanics: TournamentMechanics;
  changeLog: TournamentChangeLogEntry[];
}

export interface TournamentPublicView {
  id: string;
  slug: string;
  publicUrl: string;
  joinUrl: string;
  exerciseId?: string;
  name: string;
  tournamentType: string;
  tournamentTypeBadgeLabel?: string;
  gender: TournamentGender;
  accessLevels: string[];
  /** Display-only projection of the level rule; admission is decided by the level-decision route. */
  levelAdmission?: TournamentLevelRuleView;
  startsAt?: string;
  endsAt?: string;
  studioName?: string;
  courtName?: string;
  locationName?: string;
  trainerName?: string;
  trainerAvatarUrl?: string | null;
  participantsCount: number;
  paidParticipantsCount: number;
  waitlistCount: number;
  maxPlayers: number;
  participants?: Array<
    Pick<TournamentParticipant, 'id' | 'name' | 'levelLabel' | 'avatarUrl' | 'gender' | 'paymentStatus' | 'status'>
  >;
  waitlist?: Array<
    Pick<TournamentParticipant, 'id' | 'name' | 'levelLabel' | 'avatarUrl' | 'gender' | 'paymentStatus' | 'status'>
  >;
  registrationOpen: boolean;
  allowedManagerPhonesCount: number;
  skin: TournamentSkin;
  pricePopover?: TournamentPricePopover;
  hasFriendlySubscriptionTag?: boolean;
  summerSubscriptionOffer?: TournamentSummerSubscriptionOffer;
  pricingSnapshotStatus?: TournamentPricingSnapshotStatus;
  pricingSnapshotUpdatedAt?: string;
  pricingSnapshotVersion?: number;
  booking: TournamentBookingConfig;
  sourceTournamentId?: string;
  sourceTournament?: Pick<
    Tournament,
    | 'id'
    | 'source'
    | 'name'
    | 'status'
    | 'startsAt'
    | 'endsAt'
    | 'studioName'
    | 'courtName'
    | 'locationName'
    | 'trainerName'
    | 'exerciseTypeId'
  >;
}

export interface TournamentPublicDirectoryResponse {
  generatedAt: string;
  count: number;
  items: TournamentPublicView[];
  snapshotAgeMs?: number;
  lastSuccessfulAt?: string;
  stale?: boolean;
  refreshInProgress?: boolean;
  snapshotAvailable?: boolean;
  snapshotRefreshEnabled?: boolean;
  snapshotReadModelEnabled?: boolean;
}

export interface TournamentListSnapshotResponse {
  generatedAt: string;
  count: number;
  items: Tournament[];
  snapshotAgeMs?: number;
  lastSuccessfulAt?: string;
  stale?: boolean;
  refreshInProgress?: boolean;
  snapshotAvailable?: boolean;
  snapshotRefreshEnabled?: boolean;
  snapshotReadModelEnabled?: boolean;
  refreshScheduled: boolean;
  refreshCompleted: boolean;
  refreshReason:
    | 'disabled'
    | 'fresh'
    | 'refreshed'
    | 'refresh_failed'
    | 'cooldown'
    | 'out_of_range';
  retryAfterMs?: number;
}

export interface TournamentAccessCheckResponse {
  ok: boolean;
  code: TournamentAccessCheckCode;
  message: string;
  tournamentSlug?: string;
  accessLevels: string[];
  levelLabel?: string;
  levelDecision?: TournamentLevelDecision;
}

export interface TournamentRegistrationResponse {
  ok: boolean;
  code:
    | TournamentAccessCheckCode
    | 'REGISTERED'
    | 'WAITLISTED'
    | 'ALREADY_REGISTERED'
    | 'ALREADY_WAITLISTED'
    | 'PURCHASE_REQUIRED'
    | 'PURCHASE_STARTED'
    | 'BOOKING_FAILED';
  message: string;
  tournamentId?: string;
  tournamentSlug?: string;
  participant?: TournamentParticipant;
  payment?: TournamentJoinPaymentState;
  levelDecision?: TournamentLevelDecision;
}

export interface TournamentCustomEnergyCheckoutResponse {
  ok: true;
  exerciseId: string;
  clientId: string;
  subscriptionId?: string;
  transactionId?: string;
  paymentUrl?: string;
  toPayMinor: number;
  paymentExpiresAt?: string;
  paid?: boolean;
}

export interface TournamentMechanicsAccessResponse {
  ok: boolean;
  code: 'OK' | 'PHONE_REQUIRED' | 'ACCESS_DENIED';
  message: string;
  tournamentSlug?: string;
}

export interface TournamentClientSubscription {
  id: string;
  label: string;
  remainingUses?: number;
  description?: string;
  validUntil?: string;
  compatibleTournamentTypes?: string[];
  compatibleAccessLevels?: string[];
  productType?: 'SUBSCRIPTION' | 'ONE_TIME' | 'SERVICE';
}

export interface TournamentPublicClientProfile {
  [TRUSTED_TOURNAMENT_CLIENT]?: object;
  id: string;
  /** Authoritative Viva client id resolved by a trusted backend identity lookup. */
  clientId?: string;
  authorized: boolean;
  authSource: 'cookie' | 'headers' | 'anonymous';
  name?: string;
  phone?: string;
  phoneVerified?: boolean;
  levelLabel?: string;
  onboardingCompleted: boolean;
  subscriptions: TournamentClientSubscription[];
}

export type TournamentJoinFlowCode =
  | 'PLAYER_GENDER_REQUIRED'
  | 'GENDER_NOT_ALLOWED'
  | 'TOURNAMENT_SECURE_JOIN_REQUIRED'
  | 'TOURNAMENT_RULE_CHANGED'
  | 'AUTH_REQUIRED'
  | 'PHONE_VERIFICATION_REQUIRED'
  | 'PROFILE_REQUIRED'
  | 'PLAYER_LEVEL_REQUIRED'
  | 'READY_TO_JOIN'
  | 'SUBSCRIPTION_AVAILABLE'
  | 'PURCHASE_REQUIRED'
  | 'LEVEL_NOT_ALLOWED'
  | 'REGISTERED'
  | 'WAITLISTED'
  | 'ALREADY_REGISTERED'
  | 'ALREADY_WAITLISTED'
  | 'PLAYER_LEVEL_UNKNOWN'
  | 'LEVEL_CHECK_UNAVAILABLE'
  | 'ACTIVITY_LEVEL_INVALID';

export interface TournamentJoinPaymentState {
  required: boolean;
  code: 'NOT_REQUIRED' | 'SUBSCRIPTION_AVAILABLE' | 'PURCHASE_REQUIRED';
  message: string;
  availableSubscriptions: TournamentClientSubscription[];
  selectedSubscription?: TournamentClientSubscription;
  purchaseOptions: TournamentPurchaseOption[];
  purchaseFlowUrl?: string;
  checkoutUrl?: string;
  transactionId?: string;
}

export interface TournamentJoinFlowResponse {
  ok: boolean;
  code: TournamentJoinFlowCode;
  message: string;
  tournament: TournamentPublicView;
  client: TournamentPublicClientProfile;
  access: TournamentAccessCheckResponse;
  missingFields: Array<'phone' | 'levelLabel'>;
  levelRecovery?: {
    reasonCode: 'PLAYER_LEVEL_REQUIRED';
    returnActivityType: 'TOURNAMENT';
    returnActivityId: string;
    returnAction: 'REGISTER';
    returnUrl: string;
    selfDeclaredUrl: string;
    onboardingUrl: string;
  };
  waitlistAllowed: boolean;
  payment: TournamentJoinPaymentState;
  authRequired?: boolean;
  authUrl?: string;
  authCheckUrl?: string;
  authPollMs?: number;
  cabinetUrl?: string;
  vivaAuthorizationHeader?: string;
}

/** Read-only observation, never an admission receipt, ownership lease or eligibility proof. */
export type TournamentOwnerPreparationReason =
  | 'SNAPSHOT_UNAVAILABLE' | 'SNAPSHOT_STALE' | 'TARGET_NOT_FOUND'
  | 'MAPPING_AMBIGUOUS' | 'SOURCE_UNAVAILABLE' | 'DATA_INVALID'
  | 'READ_LIMIT_EXCEEDED' | 'READ_UNAVAILABLE';
export interface TournamentOwnerPreparationBinding {
  feedId: string;
  exerciseId: string | null;
  customTournamentId: string | null;
  customUpdatedAt: string | null;
  sourceUpdatedAt: string | null;
  snapshotGeneratedAt: string;
  snapshotLastSuccessfulAt: string;
  mappingSha256: string;
}
export type TournamentOwnerPreparation = {
  schemaVersion: 1;
  nonBinding: true;
  tournamentId: string;
  date: string;
  observedAt: string;
} & ({
  status: 'RESOLVED';
  owner: 'CUP_CUSTOM' | 'VIVA_SOURCE';
  binding: TournamentOwnerPreparationBinding;
  reason: null;
} | {
  status: 'UNKNOWN';
  owner: null;
  binding: null;
  reason: TournamentOwnerPreparationReason;
});
