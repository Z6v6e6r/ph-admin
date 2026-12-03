import { createHash } from 'node:crypto';
import type { CreatePolicyVersionDto } from '../dto/create-policy-version.dto';

/**
 * Canonical CUP binding for the RA Boost add-on.
 *
 * Only the values evidenced by the live provider read and the shipped storefront
 * are pinned here: one product, one amount, seven visits, seven days, one-day
 * activation. Nothing in this file publishes, sells, charges or grants anything.
 */

export const RA_BOOST_PRODUCT_ID = 'aa5f492e-17d1-4f02-be28-16dad1660f84';
export const RA_BOOST_SUBSCRIPTION_TYPE_CODE = 'ra-boost-7d' as const;
export const RA_BOOST_ADDON_ADAPTER_ID = 'CUP_RA_BOOST_ADDON_V1' as const;

export const RA_BOOST_AMOUNT_MINOR = 880000;
export const RA_BOOST_VALIDITY_DAYS = 7;
export const RA_BOOST_VISITS = 7;
export const RA_BOOST_ACTIVATION_DAYS = 1;

/** Same selectors the shipped storefront pins before opening the checkout. */
export const RA_BOOST_DIRECTION_IDS = Object.freeze([
  2617, 2680, 2744, 3070, 3284, 3685, 3686, 3687, 3935, 4588, 4790, 5278,
  5280, 5549, 5550, 5551, 6181, 6306, 6326, 6859, 6977, 7291
]);
export const RA_BOOST_TYPE_IDS = Object.freeze([605, 839, 847, 1013, 1613, 2349]);

/** Storefront binding: the same card the customer buys from. */
export const RA_BOOST_STOREFRONT_BINDING = Object.freeze({
  planKey: 'ra-boost',
  billingOptionId: 'weekly',
  catalogPath: '/sub_hab',
  saleFlag: 'VITE_SUB_HAB_RA_BOOST_SALE',
  ctaLabel: 'Купить РАбуста'
});

const canonicalStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalStringify(item)}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new TypeError('RA Boost capability contains an unserializable value');
  return serialized;
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
};

/**
 * Frozen capability of the add-on adapter. It carries the commercial terms and
 * the two commercial rules the owner has not approved yet, by identifier only.
 */
export const RA_BOOST_ADDON_CAPABILITY_MANIFEST = deepFreeze({
  adapterId: RA_BOOST_ADDON_ADAPTER_ID,
  contractVersion: 1,
  provider: 'VIVA' as const,
  providerProductId: RA_BOOST_PRODUCT_ID,
  subscriptionTypeCode: RA_BOOST_SUBSCRIPTION_TYPE_CODE,
  action: 'PURCHASE_ADD_ON_PRODUCT' as const,
  productAmountMinor: RA_BOOST_AMOUNT_MINOR,
  validityDays: RA_BOOST_VALIDITY_DAYS,
  visits: RA_BOOST_VISITS,
  activationDays: RA_BOOST_ACTIVATION_DAYS,
  /** One booking consumes exactly one visit, whatever the duration is. */
  usageUnitsPerBooking: 1,
  /** The add-on never discounts a booking; the participation price is quoted apart. */
  discountRules: 0,
  stationScope: 'ALL_STATIONS' as const,
  baseRequired: ['RESIDENCY', 'SUBSCRIPTION'] as const,
  baseRepurchaseAllowed: false,
  singleCardOffer: true,
  repeatPurchaseRuleId: 'RB-05',
  repeatPurchaseDefault: 'DENY_WHILE_RIGHT_EXISTS' as const,
  storefront: RA_BOOST_STOREFRONT_BINDING,
  directionIds: RA_BOOST_DIRECTION_IDS,
  typeIds: RA_BOOST_TYPE_IDS
});

export const RA_BOOST_ADDON_COMPATIBILITY = Object.freeze({
  adapterId: RA_BOOST_ADDON_CAPABILITY_MANIFEST.adapterId,
  contractVersion: RA_BOOST_ADDON_CAPABILITY_MANIFEST.contractVersion,
  capabilityDigest: `sha256:${createHash('sha256')
    .update(canonicalStringify(RA_BOOST_ADDON_CAPABILITY_MANIFEST))
    .digest('hex')}` as `sha256:${string}`
});

export class RaBoostBindingError extends Error {
  constructor(readonly code: string, readonly blockers: readonly string[]) {
    super(`RA Boost binding rejected: ${blockers.join(',')}`);
  }
}

export interface RaBoostProviderProductFacts {
  providerProductId: string;
  amountMinor: number;
  validityDays: number;
  visits: number;
  activationDays: number;
  directionIds: readonly number[];
  typeIds: readonly number[];
  /** Digest of the exact provider terms this binding was checked against. */
  termsDigest: `sha256:${string}`;
}

const idsOf = (rows: unknown): number[] | null => {
  if (!Array.isArray(rows)) return null;
  const ids = rows.map(row => row && typeof row === 'object' ? (row as Record<string, unknown>).id : row);
  return ids.every(id => Number.isSafeInteger(id)) ? (ids as number[]) : null;
};

const sameSet = (actual: readonly number[] | null, expected: readonly number[]): boolean =>
  actual !== null && actual.length === expected.length
  && [...actual].sort((left, right) => left - right).every((value, index) =>
    value === [...expected].sort((left, right) => left - right)[index]);

/**
 * Exact provider-term guard. A product that differs in amount, visits, validity,
 * activation or studio scope can never attest as the canonical RA Boost.
 */
export function assertRaBoostProviderProduct(payload: unknown): RaBoostProviderProductFacts {
  const blockers: string[] = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RaBoostBindingError('RA_BOOST_PROVIDER_PRODUCT_INVALID', ['PROVIDER_PRODUCT_MISSING']);
  }
  const product = payload as Record<string, unknown>;
  if (product.id !== RA_BOOST_PRODUCT_ID) blockers.push('PROVIDER_PRODUCT_ID_MISMATCH');
  if (product.cost !== RA_BOOST_AMOUNT_MINOR) blockers.push('PROVIDER_AMOUNT_MISMATCH');
  const discountPrice = product.discountPrice;
  if (discountPrice !== undefined && discountPrice !== null && discountPrice !== RA_BOOST_AMOUNT_MINOR) {
    blockers.push('PROVIDER_DISCOUNT_PRICE_MISMATCH');
  }
  if (product.validityDays !== RA_BOOST_VALIDITY_DAYS) blockers.push('PROVIDER_VALIDITY_MISMATCH');
  if (product.validityMonths !== null && product.validityMonths !== undefined) blockers.push('PROVIDER_VALIDITY_MONTHS_FORBIDDEN');
  if (product.visits !== RA_BOOST_VISITS) blockers.push('PROVIDER_VISITS_MISMATCH');
  if (product.activationDays !== RA_BOOST_ACTIVATION_DAYS) blockers.push('PROVIDER_ACTIVATION_MISMATCH');
  if (product.type !== 'GROUP') blockers.push('PROVIDER_TYPE_MISMATCH');
  if (product.variant !== 'BY_VISITS') blockers.push('PROVIDER_VARIANT_MISMATCH');
  if (product.appliesTo !== 'BOOKING') blockers.push('PROVIDER_APPLIES_TO_MISMATCH');
  if (product.hasStudioLimitation !== false) blockers.push('PROVIDER_STUDIO_LIMITATION_FORBIDDEN');
  if (Array.isArray(product.availableStudios) && product.availableStudios.length !== 0) {
    blockers.push('PROVIDER_STUDIO_LIST_FORBIDDEN');
  }
  if (product.hasDayLimitation !== false) blockers.push('PROVIDER_DAY_LIMITATION_FORBIDDEN');
  if (product.hasTimeRangeLimitation !== false) blockers.push('PROVIDER_TIME_RANGE_LIMITATION_FORBIDDEN');
  if (product.hasDayTimeLimitation !== false) blockers.push('PROVIDER_DAY_TIME_LIMITATION_FORBIDDEN');
  if (product.freezingDays !== 0 && product.freezingDays !== undefined) blockers.push('PROVIDER_FREEZING_FORBIDDEN');
  if (product.onlyInternalSale === true) blockers.push('PROVIDER_INTERNAL_ONLY_FORBIDDEN');
  if (product.showToUser !== undefined && product.showToUser !== true) blockers.push('PROVIDER_HIDDEN_PRODUCT');
  if (product.hasDirectionLimitation !== true) blockers.push('PROVIDER_DIRECTION_SCOPE_UNPINNED');
  else if (!sameSet(idsOf(product.availableDirections), RA_BOOST_DIRECTION_IDS)) blockers.push('PROVIDER_DIRECTION_SCOPE_MISMATCH');
  if (product.hasTypeLimitation !== true) blockers.push('PROVIDER_TYPE_SCOPE_UNPINNED');
  else if (!sameSet(idsOf(product.availableTypes), RA_BOOST_TYPE_IDS)) blockers.push('PROVIDER_TYPE_SCOPE_MISMATCH');
  if (blockers.length) throw new RaBoostBindingError('RA_BOOST_PROVIDER_TERMS_MISMATCH', blockers);
  return {
    providerProductId: RA_BOOST_PRODUCT_ID,
    amountMinor: RA_BOOST_AMOUNT_MINOR,
    validityDays: RA_BOOST_VALIDITY_DAYS,
    visits: RA_BOOST_VISITS,
    activationDays: RA_BOOST_ACTIVATION_DAYS,
    directionIds: [...RA_BOOST_DIRECTION_IDS],
    typeIds: [...RA_BOOST_TYPE_IDS],
    termsDigest: `sha256:${createHash('sha256')
      .update(canonicalStringify({
        productId: RA_BOOST_PRODUCT_ID, amountMinor: RA_BOOST_AMOUNT_MINOR,
        validityDays: RA_BOOST_VALIDITY_DAYS, visits: RA_BOOST_VISITS,
        activationDays: RA_BOOST_ACTIVATION_DAYS,
        directionIds: RA_BOOST_DIRECTION_IDS, typeIds: RA_BOOST_TYPE_IDS
      }))
      .digest('hex')}`
  };
}

/**
 * Draft policy for the add-on subscription type. It grants no money benefit:
 * RA Boost sells visits, and the participation price stays a separate quote.
 */
export function buildRaBoostAddOnPolicyCandidate(input: { effectiveAt: string }): CreatePolicyVersionDto {
  const effectiveAt = Date.parse(input.effectiveAt);
  if (!Number.isFinite(effectiveAt)) throw new Error('RA_BOOST_EFFECTIVE_AT_INVALID');
  return {
    effectiveAt: new Date(effectiveAt).toISOString(),
    applyTo: 'NEW_ONLY',
    validityDays: RA_BOOST_VALIDITY_DAYS,
    createGame: { enabled: true, durationsMinutes: [60, 90, 120] },
    joinGame: { enabled: true, minDurationMinutes: 60, maxDurationMinutes: 120 },
    maxActiveServices: 0,
    bookingWindowDays: 1,
    dailyUsageLimit: 0,
    activeServiceScope: 'SUBSCRIPTION_BENEFIT_ONLY',
    activeServicesLimit: { enabled: false, max: null, scope: 'SUBSCRIPTION_BENEFIT_ONLY' },
    bookingWindow: { enabled: false, days: null },
    usageUnitsByDuration: { '60': 1, '90': 1, '120': 1 },
    stationAccessRules: [{
      ruleId: 'ra-boost:all-stations', enabled: true, priority: 100,
      selector: { kind: 'ALL_STATIONS', stationIds: [] },
      surcharge: { kind: 'NONE', amountMinor: 0 }
    }],
    benefitRules: [],
    providerBinding: { provider: 'VIVA', externalId: RA_BOOST_PRODUCT_ID, referenceKind: 'PRODUCT_CANDIDATE' },
    capabilities: {
      lifecycle: {
        activationMode: 'PURCHASE', activationWindowDays: RA_BOOST_ACTIVATION_DAYS,
        fixedActivationAt: null, fixedActivationTimeZone: 'Europe/Moscow',
        gracePeriodDays: 0, allowBookingsAfterExpiry: false,
        freeze: { enabled: false, maxDaysPerYear: 0, maxPeriodsPerYear: 0, minDaysPerPeriod: 0, extendsValidity: false },
        adminExtension: { enabled: false, maxDays: 0, reasonRequired: true }
      },
      usage: {
        weeklyUsageLimit: null, monthlyUsageLimit: null, maxFutureBookings: null,
        minHoursBetweenUses: 0, guestPassesPerMonth: 0, earlyBookingAccessHours: 0,
        waitlistPriority: false, crossStationMode: 'ALLOWED', crossStationSurchargeMinor: 0, blackoutDates: []
      },
      cancellation: {
        freeCancellationHours: { GAME: 24, GROUP_TRAINING: 24, TOURNAMENT: 48 },
        lateCancellationUsageUnits: 0, noShowUsageUnits: 0, noShowBlockDays: 0,
        stationCancellationRestoresUsage: false, reschedulePolicy: 'REVALIDATE'
      },
      commerce: {
        renewalMode: 'DISABLED', renewalWindowDays: 0, priceLockEnabled: false,
        renewalDiscountPercent: 0, purchaseLimitPerClient: 1, reservationTtlMinutes: 15,
        waitlistWhenSoldOut: false, promoCodesAllowed: false, installmentsAllowed: false,
        upgradeDowngradeMode: 'DISABLED', terminationRefundMode: 'NONE', coolingOffDays: 0,
        giftable: false, transferable: false, familySeats: 1, corporateSeats: 1,
        maxConcurrentSubscriptions: 1, consumptionPriority: 'EXPIRING_FIRST'
      },
      engagement: {
        showSavings: false, showBreakEvenProgress: false, expirationReminderDays: [],
        referralEnabled: false, renewalBonusEnabled: false, personalizedRecommendationsEnabled: false
      },
      analytics: {
        trackRevenue: true, trackRefunds: true, trackBreakage: false, trackMargin: true,
        trackPeakLoad: false, trackChurn: true, trackCohorts: false, attributionTag: null
      }
    }
  };
}

const ALL_UNITS_ONE = (units: { '60': number; '90': number; '120': number }): boolean =>
  units['60'] === 1 && units['90'] === 1 && units['120'] === 1;

/** Blockers that keep a draft RA Boost policy from ever attesting as the add-on. */
export function raBoostAddOnPolicyBlockers(policy: CreatePolicyVersionDto): string[] {
  const blockers: string[] = [];
  const binding = policy.providerBinding;
  if (!binding || binding.provider !== 'VIVA' || binding.externalId !== RA_BOOST_PRODUCT_ID) {
    blockers.push('PROVIDER_BINDING_MISMATCH');
  }
  if (policy.validityDays !== RA_BOOST_VALIDITY_DAYS) blockers.push('VALIDITY_DAYS_MISMATCH');
  if (policy.applyTo !== 'NEW_ONLY') blockers.push('APPLY_TO_MUST_BE_NEW_ONLY');
  if (policy.benefitRules.some(rule => rule.enabled)) blockers.push('MONEY_BENEFIT_FORBIDDEN');
  if (!ALL_UNITS_ONE(policy.usageUnitsByDuration)) blockers.push('USAGE_UNITS_PER_BOOKING_MISMATCH');
  if (policy.dailyUsageLimit !== 0) blockers.push('DAILY_USAGE_LIMIT_FORBIDDEN');
  if (policy.activeServicesLimit?.enabled !== false) blockers.push('ACTIVE_SERVICES_LIMIT_FORBIDDEN');
  const lifecycle = policy.capabilities?.lifecycle;
  if (!lifecycle || lifecycle.activationMode !== 'PURCHASE'
    || lifecycle.activationWindowDays !== RA_BOOST_ACTIVATION_DAYS
    || lifecycle.allowBookingsAfterExpiry !== false) blockers.push('LIFECYCLE_MISMATCH');
  const commerce = policy.capabilities?.commerce;
  if (!commerce || commerce.renewalMode !== 'DISABLED' || commerce.giftable !== false
    || commerce.transferable !== false || commerce.installmentsAllowed !== false
    || commerce.promoCodesAllowed !== false || commerce.maxConcurrentSubscriptions !== 1) {
    blockers.push('COMMERCE_MISMATCH');
  }
  const access = policy.stationAccessRules ?? [];
  if (access.length !== 1 || access[0]?.selector.kind !== 'ALL_STATIONS') blockers.push('STATION_SCOPE_MISMATCH');
  return blockers;
}

export type RaBoostBaseKind = 'RESIDENCY' | 'SUBSCRIPTION';

/**
 * The add-on is sold on one card together with an existing base. The base is
 * never charged again, and the participation price is a separate quote.
 */
export function assertRaBoostCombinedOffer(input: {
  baseKind: RaBoostBaseKind | null;
  baseRepurchaseCharged: boolean;
  productChargeMinor: number;
  participationQuoteMinor: number | null;
}): void {
  const blockers: string[] = [];
  if (input.baseKind === null) blockers.push('RA_BOOST_BASE_REQUIRED');
  if (input.baseRepurchaseCharged) blockers.push('RA_BOOST_BASE_REPURCHASE_FORBIDDEN');
  if (input.productChargeMinor !== RA_BOOST_AMOUNT_MINOR) blockers.push('RA_BOOST_PRODUCT_CHARGE_MISMATCH');
  if (input.participationQuoteMinor !== null && input.participationQuoteMinor < 0) {
    blockers.push('RA_BOOST_PARTICIPATION_QUOTE_INVALID');
  }
  if (blockers.length) throw new RaBoostBindingError('RA_BOOST_COMBINED_OFFER_REJECTED', blockers);
}
