import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CreatePolicyVersionDto } from './dto/create-policy-version.dto';
import type {
  SubscriptionCapabilities,
  SubscriptionRuntimeCompatibility, SubscriptionRuntimeProjectionSnapshot
} from './subscriptions.types';

export const ORBIT_PRODUCT_ID = '0812fb95-970a-43ad-8475-eb3c1f48f5dd';
export const ORBIT_ADAPTER = 'LK_NODE_RED_ORBIT_BOOKING_V1';
export const ORBIT_TYPE = { code: 'orbit', title: 'Орбита',
  description: 'Одно посещение до 60 минут по Москве. После восьми активных записей сохраняется скидка по формату.' };
const KEEP = 'KEEP_CATEGORY_DISCOUNT';
const SCOPE = 'SUBSCRIPTION_BENEFIT_ONLY';
const actions = ['BOOK_GROUP_TRAINING', 'BOOK_TOURNAMENT', 'CREATE_GAME', 'JOIN_GAME'] as const;
const formats = {
  GAME: { percentage: 30, actions: ['CREATE_GAME', 'JOIN_GAME'] },
  GROUP_TRAINING: { percentage: 50, actions: ['BOOK_GROUP_TRAINING'] },
  TOURNAMENT: { percentage: 50, actions: ['BOOK_TOURNAMENT'] }
} as const;

// A provider selector, never the ID of an individual event. Only this
// adapter can attest it. Viva resolves the actual event for each instance.
const SELECTOR = 'viva:eligible';
const terms = Object.freeze({
  productId: ORBIT_PRODUCT_ID, maxActiveBookings: 8, dailyVisits: 1, includedMinutes: 60,
  timeZone: 'Europe/Moscow', limitExceeded: KEEP, eligibility: SELECTOR,
  gameOverageDiscountPercent: formats.GAME.percentage,
  groupTrainingDiscountPercent: formats.GROUP_TRAINING.percentage,
  tournamentDiscountPercent: formats.TOURNAMENT.percentage
});
export const ORBIT_COMPATIBILITY: SubscriptionRuntimeCompatibility = Object.freeze({
  adapterId: 'LK1_ORBIT_BOOKING', contractVersion: 1,
  capabilityDigest: `sha256:${createHash('sha256').update(JSON.stringify(terms)).digest('hex')}` as const
});

const benefits = () => (Object.keys(formats) as (keyof typeof formats)[]).map(category => ({
  ruleId: 'orbit:' + category.toLowerCase(), category, enabled: true, priority: 100,
  actions: [...formats[category].actions], externalEventTypeIds: [SELECTOR], productTypeIds: [],
  stationIds: [], allStations: true, durationMinutes: [60, 90, 120] as (60 | 90 | 120)[],
  kind: 'PERCENT_DISCOUNT' as const, percentage: formats[category].percentage, valueMinor: null, partialPrice: null
}));
const limit = () => ({ enabled: true, max: terms.maxActiveBookings, scope: SCOPE, limitExceeded: KEEP } as const);
const daily = () => ({ actions: [...actions], limitExceeded: KEEP as typeof KEEP, percentage: null });
const units = () => ({ '60': 1, '90': 1, '120': 1 });
const stations = () => [{ ruleId: 'orbit:eligible-stations', enabled: true, priority: 100,
  selector: { kind: 'ALL_STATIONS' as const, stationIds: [] }, surcharge: { kind: 'NONE' as const, amountMinor: 0 } }];

export function buildOrbitPolicyCandidate(effectiveAt: string, defaults: SubscriptionCapabilities): CreatePolicyVersionDto {
  return {
    effectiveAt, applyTo: 'ACTIVE_AND_NEW', validityDays: 30,
    createGame: { enabled: true, durationsMinutes: [60, 90, 120] },
    joinGame: { enabled: true, minDurationMinutes: 60, maxDurationMinutes: 120 },
    maxActiveServices: terms.maxActiveBookings, activeServiceScope: SCOPE, activeServicesLimit: limit(),
    bookingWindowDays: 1, bookingWindow: { enabled: false, days: null },
    dailyUsageLimit: terms.dailyVisits, dailyUsagePolicy: daily(), usageUnitsByDuration: units(),
    stationAccessRules: stations(), benefitRules: benefits(),
    providerBinding: { provider: 'VIVA', externalId: ORBIT_PRODUCT_ID, referenceKind: 'PRODUCT_CANDIDATE' },
    capabilities: { ...defaults, lifecycle: { ...defaults.lifecycle, activationMode: 'FIRST_USE',
      activationWindowDays: 1, adminExtension: { enabled: false, maxDays: 0, reasonRequired: true } } }
  };
}

export function usesOrbitMode(p: {
  activeServicesLimit?: { limitExceeded?: string }; dailyUsagePolicy?: { limitExceeded: string };
  benefitRules: { externalEventTypeIds: string[] }[];
}) {
  return p.activeServicesLimit?.limitExceeded === KEEP || p.dailyUsagePolicy?.limitExceeded === KEEP
    || p.benefitRules.some(r => r.externalEventTypeIds.includes(SELECTOR));
}

// Publication and readback use the same closed v1 profile. A future adapter
// must explicitly handle any new surcharge, scope, sale period or visit shape.
export const orbitVisit = () => ({ eligibility: 'VIVA', includedMinutes: terms.includedMinutes, overage: 'PROPORTIONAL' } as const);

export function orbitPolicyMatches(p: SubscriptionRuntimeProjectionSnapshot): boolean {
  const life = p.lifecycle;
  return isDeepStrictEqual(p.orbitVisit, orbitVisit()) && p.runtimeSchemaVersion === 1 && p.status === 'PUBLISHED' && p.policyVersion === 1
    && p.timeZone === terms.timeZone && isDeepStrictEqual(p.activeServicesLimit, limit())
    && p.dailyUsageLimit === terms.dailyVisits && isDeepStrictEqual(p.dailyUsagePolicy, daily())
    && isDeepStrictEqual(p.usageUnitsByDuration, units()) && isDeepStrictEqual(p.stationAccessRules, stations())
    && isDeepStrictEqual(p.benefitRules, benefits()) && !p.bookingWindow.enabled && p.bookingWindow.days === null
    && p.createGame.enabled && isDeepStrictEqual(p.createGame.durationsMinutes, [60, 90, 120])
    && p.joinGame.enabled && p.joinGame.minDurationMinutes === 60 && p.joinGame.maxDurationMinutes === 120
    && life.activationMode === 'FIRST_USE' && life.activationWindowDays === 1 && life.validityDays === 30
    && life.fixedActivationAt === null && life.fixedActivationTimeZone === terms.timeZone && life.allowBookingsAfterExpiry === false
    && isDeepStrictEqual(p.usage, { weeklyUsageLimit: null, monthlyUsageLimit: null, maxFutureBookings: null,
      minHoursBetweenUses: 0, blackoutDates: [] });
}

export function orbitRule(p: SubscriptionRuntimeProjectionSnapshot) {
  if (!orbitPolicyMatches(p)) throw new Error('ORBIT_POLICY_UNSUPPORTED');
  return { ...terms, includedMinutes: p.orbitVisit!.includedMinutes, maxActiveBookings: p.activeServicesLimit.max!, dailyVisits: p.dailyUsageLimit,
    gameOverageDiscountPercent: p.benefitRules[0].percentage!,
    groupTrainingDiscountPercent: p.benefitRules[1].percentage!,
    tournamentDiscountPercent: p.benefitRules[2].percentage! };
}
