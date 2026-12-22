import * as assert from 'node:assert/strict';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { evaluateSubscriptionShadowQuote } from '../src/subscriptions/subscription-shadow-quote';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import type {
  StoredSubscriptionEntitlementAggregate,
  StoredSubscriptionInstance,
  StoredSubscriptionPolicyPublication,
  SubscriptionShadowQuoteResolvedTarget
} from '../src/subscriptions/subscriptions.types';
import { evaluateTournamentLevelAdmission } from '../src/tournaments/tournament-level-admission';
import {
  TournamentServerBookingCoordinator,
  type ProviderBookingResult,
  type ProviderCheckoutResult,
  type TournamentServerBookingAdmission,
  type TournamentServerBookingAttempt,
  type TournamentServerBookingStore
} from '../src/tournaments/tournament-server-booking';
import {
  applyResidencyTournamentDecision,
  residencyTournamentDigest,
  residencyTournamentQuoteFromShadow,
  ResidencyTournamentBookingError,
  resolveResidencyTournamentBooking,
  type ResidencyTournamentAttempt,
  type ResidencyTournamentBookingDecision,
  type ResidencyTournamentPurchase,
  type ResidencyTournamentQuote,
  type ResidencyTournamentTarget
} from '../src/tournaments/residency-tournament-booking';

const NOW = Date.parse('2026-12-14T09:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();
const TARGET_START = '2026-12-16T09:00:00.000Z';
const TARGET_END = '2026-12-16T11:00:00.000Z';
const ACTIVE_FROM = '2026-12-14T08:55:00.000Z';
const ACTIVE_TO = '2027-01-13T08:55:00.000Z';
const CLIENT_ID = 'client-1';
const CLIENT_SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_ID = 'residency:client-1';
const ORDER_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_HASH = 'c'.repeat(64);

type Projection = StoredSubscriptionPolicyPublication['runtimeProjection'];

function publicationFixture(): StoredSubscriptionPolicyPublication {
  const rules = (category: 'GAME' | 'GROUP_TRAINING' | 'TOURNAMENT') => ({
    ruleId: `residency:${category.toLowerCase()}`,
    enabled: true,
    category,
    actions: category === 'GAME' ? ['CREATE_GAME', 'JOIN_GAME'] as const
      : category === 'TOURNAMENT' ? ['BOOK_TOURNAMENT'] as const : ['BOOK_GROUP_TRAINING'] as const,
    externalEventTypeIds: [`event_type:${category.toLowerCase()}`],
    productTypeIds: [] as string[],
    durationMinutes: [60, 90, 120] as Array<60 | 90 | 120>,
    stationIds: [] as string[],
    allStations: true,
    kind: 'PERCENT_DISCOUNT' as const,
    valueMinor: null,
    percentage: category === 'GAME' ? 30 : 50,
    partialPrice: null,
    priority: 100
  });
  const runtimeProjection = {
    runtimeSchemaVersion: 1,
    subscriptionTypeId: 'subscription_type:residency',
    policyVersion: 2,
    status: 'PUBLISHED',
    effectiveAt: '2026-12-01T00:00:00.000Z',
    timeZone: 'Europe/Moscow',
    createGame: { enabled: true, durationsMinutes: [60, 90, 120] as Array<60 | 90 | 120> },
    joinGame: { enabled: true, minDurationMinutes: 60, maxDurationMinutes: 120 },
    activeServicesLimit: { enabled: false, max: null, scope: 'SUBSCRIPTION_BENEFIT_ONLY' as const },
    bookingWindow: { enabled: false, days: null },
    dailyUsageLimit: 0,
    usageUnitsByDuration: { '60': 0, '90': 0, '120': 0 },
    stationAccessRules: [{
      ruleId: 'residency:all-stations', enabled: true, priority: 100,
      selector: { kind: 'ALL_STATIONS' as const, stationIds: [] },
      surcharge: { kind: 'NONE' as const, amountMinor: 0 }
    }],
    benefitRules: [rules('GAME'), rules('GROUP_TRAINING'), rules('TOURNAMENT')],
    lifecycle: {
      validityDays: 30, activationMode: 'PURCHASE' as const, activationWindowDays: 0,
      fixedActivationAt: null, allowBookingsAfterExpiry: false
    },
    usage: {
      weeklyUsageLimit: null, monthlyUsageLimit: null, maxFutureBookings: null,
      minHoursBetweenUses: 0, blackoutDates: [] as string[]
    }
  } as unknown as Projection;
  return {
    schemaVersion: 1,
    publicationId: 'publication:residency-v2',
    subscriptionTypeId: runtimeProjection.subscriptionTypeId,
    policyVersion: runtimeProjection.policyVersion,
    policyDigest: computeSubscriptionRuntimeProjectionDigest(runtimeProjection),
    mappingId: 'mapping:residency',
    dictionaryRevision: 'dictionary:residency-2026-12-01',
    runtimeProjection,
    state: 'PUBLISHED',
    effectiveAt: runtimeProjection.effectiveAt,
    publishedAt: '2026-12-01T00:00:00.000Z',
    publishedBy: 'admin:subscriptions',
    supersededAt: null,
    supersededBy: null,
    impactPreviewRef: 'impact:residency-v2',
    approvalAuditRef: 'audit:residency-v2'
  };
}

function instanceFixture(): StoredSubscriptionInstance {
  return {
    schemaVersion: 1,
    subscriptionInstanceId: INSTANCE_ID,
    tenantId: 'tenant-1',
    subscriptionTypeId: 'subscription_type:residency',
    policyVersion: 2,
    policyDigest: publicationFixture().policyDigest,
    mappingId: 'mapping:residency',
    provider: 'VIVA',
    providerProductId: RESIDENCY_PRODUCT_ID,
    providerClientId: CLIENT_ID,
    clientSubscriptionId: CLIENT_SUBSCRIPTION_ID,
    clientRefHash: 'b'.repeat(64),
    homeStationId: 'studio-1',
    releaseProgramId: 'release_program:residency',
    releasePhaseId: 'release_phase:first',
    purchasePrice: { amountMinor: 79_000, currency: 'RUB' },
    state: 'ACTIVE',
    purchasedAt: ACTIVE_FROM,
    activeFrom: ACTIVE_FROM,
    activeTo: ACTIVE_TO,
    frozenUntil: null,
    renewalPredecessorId: null,
    renewalSuccessorId: null,
    evidence: {
      paymentEvidenceRef: 'evidence:payment',
      providerInstanceEvidenceRef: 'evidence:instance',
      lastReadBackEvidenceRef: 'evidence:instance'
    },
    reconciliation: { state: 'CURRENT', asOf: '2026-12-14T08:59:50.000Z', evidenceRef: 'evidence:instance-current' },
    revision: 1,
    createdAt: ACTIVE_FROM,
    updatedAt: '2026-12-14T08:59:50.000Z'
  };
}

function aggregateFixture(): StoredSubscriptionEntitlementAggregate {
  return {
    schemaVersion: 1,
    subscriptionInstanceId: INSTANCE_ID,
    revision: 1,
    activeServiceScope: 'SUBSCRIPTION_BENEFIT_ONLY',
    activeServiceCount: 0,
    activeServices: [],
    dailyUsage: {},
    weeklyUsage: {},
    monthlyUsage: {},
    futureBookingCount: 0,
    futureServiceStartsAt: [],
    remainingUnits: 0,
    reconciliation: { state: 'CURRENT', asOf: '2026-12-14T08:59:50.000Z', evidenceRef: 'evidence:aggregate' },
    createdAt: ACTIVE_FROM,
    updatedAt: '2026-12-14T08:59:50.000Z'
  };
}

function targetContents(basePriceMinor = 200_000) {
  return {
    tournamentId: 't-1', exerciseId: 'exercise-1', studioId: 'studio-1',
    startsAt: TARGET_START, endsAt: TARGET_END, basePriceMinor
  };
}

function target(basePriceMinor = 200_000): ResidencyTournamentTarget {
  const contents = targetContents(basePriceMinor);
  return { ...contents, targetDigest: residencyTournamentDigest(contents) };
}

function resolvedTarget(basePriceMinor = 200_000): SubscriptionShadowQuoteResolvedTarget {
  return {
    resolutionSource: 'SERVER',
    targetId: 'tournament:t-1',
    stationId: 'studio-1',
    category: 'TOURNAMENT',
    externalEventTypeId: 'event_type:tournament',
    productTypeId: null,
    durationMinutes: 120,
    startsAt: TARGET_START,
    basePriceMinor,
    currency: 'RUB',
    dictionaryRevision: 'dictionary:residency-2026-12-01',
    evidenceRef: 'evidence:tournament',
    priceEvidenceRef: 'evidence:tournament-price',
    resolvedAt: '2026-12-14T08:59:50.000Z'
  };
}

function quote(basePriceMinor = 200_000): ResidencyTournamentQuote {
  const result = evaluateSubscriptionShadowQuote({
    evaluatedAt: NOW_ISO,
    publication: publicationFixture(),
    instance: instanceFixture(),
    aggregate: aggregateFixture(),
    action: 'BOOK_TOURNAMENT',
    target: resolvedTarget(basePriceMinor)
  });
  assert.equal(result.eligible, true, JSON.stringify(result.blockers));
  assert.ok(result.benefit);
  assert.equal(result.benefit.kind, 'PERCENT_DISCOUNT');
  return residencyTournamentQuoteFromShadow(result, target(basePriceMinor).targetDigest);
}

function purchase(overrides: Partial<ResidencyTournamentPurchase> = {}): ResidencyTournamentPurchase {
  return {
    orderId: ORDER_ID,
    requestHash: REQUEST_HASH,
    returnTarget: 'lk1tournament',
    productId: RESIDENCY_PRODUCT_ID,
    providerTransactionId: 'transaction-1',
    paidAt: ACTIVE_FROM,
    amountMinor: 79_000,
    currency: 'RUB',
    clientId: CLIENT_ID,
    clientSubscriptionId: CLIENT_SUBSCRIPTION_ID,
    subscriptionInstanceId: INSTANCE_ID,
    activeFrom: ACTIVE_FROM,
    activeTo: ACTIVE_TO,
    originalTarget: {
      tournamentId: 't-1', exerciseId: 'exercise-1', stationId: 'studio-1', startsAt: TARGET_START, endsAt: TARGET_END,
      digest: 'e'.repeat(64)
    },
    ...overrides
  };
}

function admission(basePriceMinor = 200_000, allowed = true): TournamentServerBookingAdmission {
  const decision = evaluateTournamentLevelAdmission(
    { id: 't-1', accessLevels: ['3', '3.125', '3.25', '3.375', '3.5'], levelTolerance: 0.2,
      updatedAt: '2026-12-01T00:00:00.000Z' },
    allowed ? { status: 'OK', ratingNumeric: 3.31 } : { status: 'OK', ratingNumeric: 6 },
    { mode: 'ENFORCE', now: new Date(NOW) }
  );
  assert.equal(decision.allowed, allowed);
  return {
    tournamentId: 't-1',
    exerciseId: 'exercise-1',
    studioId: 'studio-1',
    levelMode: 'ENFORCE',
    decision,
    actor: { clientId: CLIENT_ID, phone: '79990000000' },
    price: { baseAmountMinor: basePriceMinor, discountMinor: 0, discountReason: 'Турнир', productId: null },
    otherRefusal: null
  };
}

function resolve(overrides: {
  purchase?: ResidencyTournamentPurchase | null;
  target?: ResidencyTournamentTarget;
  admission?: TournamentServerBookingAdmission;
  quote?: ResidencyTournamentQuote;
  attempt?: ResidencyTournamentAttempt | null;
} = {}): ResidencyTournamentBookingDecision {
  return resolveResidencyTournamentBooking({
    purchase: overrides.purchase === undefined ? purchase() : overrides.purchase,
    target: overrides.target ?? target(),
    admission: overrides.admission ?? admission(),
    quote: overrides.quote ?? quote(),
    attempt: overrides.attempt ?? null,
    now: NOW
  });
}

class MemoryStore implements TournamentServerBookingStore {
  rows = new Map<string, TournamentServerBookingAttempt>();
  async find(id: string) {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }
  async insert(doc: TournamentServerBookingAttempt) {
    if (this.rows.has(doc._id)) return false;
    this.rows.set(doc._id, structuredClone(doc));
    return true;
  }
  async replace(doc: TournamentServerBookingAttempt, expectedRevision: number) {
    const row = this.rows.get(doc._id);
    if (!row || row.revision !== expectedRevision) return false;
    this.rows.set(doc._id, structuredClone(doc));
    return true;
  }
}

function coordinatorHarness(decision: ResidencyTournamentBookingDecision, baseAdmission = admission()) {
  const store = new MemoryStore();
  const calls = { booking: 0, checkout: 0, checkoutPrice: null as null | Record<string, unknown> };
  const coordinator = new TournamentServerBookingCoordinator({
    mode: () => 'ENABLED',
    assertNewOperationsOpen: () => {},
    admission: { admit: async () => applyResidencyTournamentDecision(baseAdmission, decision) },
    store,
    claimBooking: async (doc, expectedRevision) => await store.replace(doc, expectedRevision) ? 'CLAIMED' : 'STALE',
    booking: {
      createBooking: async (): Promise<ProviderBookingResult> => {
        calls.booking += 1;
        return { outcome: 'CREATED', bookingId: 'booking-1' };
      },
      findBooking: async () => null
    },
    checkout: {
      createCheckout: async (input): Promise<ProviderCheckoutResult> => {
        calls.checkout += 1;
        calls.checkoutPrice = input.price as unknown as Record<string, unknown>;
        const toPay = input.price.baseAmountMinor - input.price.discountMinor;
        return {
          outcome: 'CREATED', transactionId: 'transaction-1',
          paymentUrl: toPay > 0 ? 'https://pay.example/transaction-1' : null,
          toPayMinor: toPay, paid: toPay === 0, expiresAt: null
        };
      }
    },
    now: () => new Date(NOW)
  });
  return { coordinator, calls, store };
}

async function main() {
  // Discounted: the adapter proves the four links and the existing coordinator
  // books once and creates exactly one checkout for the quote's own final price.
  {
    const decision = resolve();
    assert.equal(decision.state, 'READY');
    if (decision.state !== 'READY') return;
    assert.equal(decision.continuation, 'START');
    assert.equal(decision.price.baseAmountMinor, 200_000);
    assert.equal(decision.price.discountMinor, 100_000);
    assert.equal(decision.price.productId, RESIDENCY_PRODUCT_ID);
    assert.match(decision.binding.bindingDigest, /^[a-f0-9]{64}$/);
    assert.match(decision.binding.quoteDigest, /^[a-f0-9]{64}$/);
    const applied = applyResidencyTournamentDecision(admission(), decision);
    assert.equal(applied.price?.discountMinor, 100_000);
    const harness = coordinatorHarness(decision);
    const view = await harness.coordinator.join('t-1', 'Bearer fixture', 'fixture-key-0001');
    assert.ok(!('refused' in view));
    assert.equal(view.state, 'PAYMENT_PENDING');
    assert.equal(view.toPayMinor, 100_000);
    assert.ok(view.paymentUrl);
    assert.equal(harness.calls.booking, 1);
    assert.equal(harness.calls.checkout, 1);
    assert.equal(harness.calls.checkoutPrice?.discountMinor, 100_000);
    assert.equal((await harness.store.find('t-1:client-1'))?.price.discountMinor, 100_000);
  }

  // Ordinary path without a residency purchase must stay byte-for-byte on the
  // organizer-configured price; the adapter never invents a discount.
  {
    const decision = resolve({ purchase: null });
    assert.equal(decision.state, 'PASS_THROUGH');
    const base = admission();
    assert.equal(applyResidencyTournamentDecision(base, decision).price, base.price);
    const harness = coordinatorHarness(decision, base);
    const view = await harness.coordinator.join('t-1', 'Bearer fixture', 'fixture-key-0002');
    assert.ok(!('refused' in view));
    assert.equal(view.state, 'PAYMENT_PENDING');
    assert.equal(view.toPayMinor, 200_000);
    assert.equal(harness.calls.checkoutPrice?.discountMinor, 0);
  }

  // A genuine zero result from the authoritative quote (free tournament) is
  // confirmed without a payable link and without a second client-side price.
  {
    const zeroTarget = target(0);
    const zeroQuote = quote(0);
    const zeroPurchase = purchase({ originalTarget: { ...purchase().originalTarget, startsAt: zeroTarget.startsAt } });
    const decision = resolve({ purchase: zeroPurchase, target: zeroTarget, admission: admission(0), quote: zeroQuote });
    assert.equal(decision.state, 'READY');
    if (decision.state !== 'READY') return;
    assert.equal(decision.price.baseAmountMinor, 0);
    assert.equal(decision.price.discountMinor, 0);
    const harness = coordinatorHarness(decision, admission(0));
    const view = await harness.coordinator.join('t-1', 'Bearer fixture', 'fixture-key-0003');
    assert.ok(!('refused' in view));
    assert.equal(view.state, 'CONFIRMED');
    assert.equal(view.toPayMinor, 0);
    assert.equal(view.paymentUrl, null);
    assert.equal(harness.calls.checkout, 1);
  }

  // Level refusal: no booking and no checkout are reachable.
  {
    const decision = resolve({ admission: admission(200_000, false) });
    assert.equal(decision.state, 'REFUSED');
    if (decision.state !== 'REFUSED') return;
    assert.equal(decision.code, 'RESIDENCY_TOURNAMENT_LEVEL_REFUSED');
    assert.throws(() => applyResidencyTournamentDecision(admission(200_000, false), decision), (error: unknown) =>
      error instanceof ResidencyTournamentBookingError && error.httpStatus === 403);
  }

  // The right must cover the whole tournament and be active now.
  {
    const short = resolve({ purchase: purchase({ activeTo: '2026-12-16T10:00:00.000Z' }) });
    assert.equal(short.state, 'REFUSED');
    if (short.state === 'REFUSED') assert.equal(short.code, 'RESIDENCY_TOURNAMENT_RIGHT_WINDOW_SHORT');
    const expired = resolve({ purchase: purchase({ activeFrom: '2026-11-01T00:00:00.000Z', activeTo: '2026-12-01T00:00:00.000Z' }) });
    assert.equal(expired.state, 'REFUSED');
    if (expired.state === 'REFUSED') assert.equal(expired.code, 'RESIDENCY_TOURNAMENT_RIGHT_NOT_ACTIVE');
  }

  // The original tournament digest is immutable across the purchase.
  {
    const changed = resolve({ purchase: purchase({ originalTarget: { ...purchase().originalTarget, exerciseId: 'other-exercise' } }) });
    assert.equal(changed.state, 'REFUSED');
    if (changed.state === 'REFUSED') assert.equal(changed.code, 'RESIDENCY_TOURNAMENT_TARGET_CHANGED');
    const durationChanged = resolve({ purchase: purchase({ originalTarget: {
      ...purchase().originalTarget, endsAt: '2026-12-16T12:00:00.000Z' } }) });
    assert.equal(durationChanged.state, 'REFUSED');
    if (durationChanged.state === 'REFUSED') assert.equal(durationChanged.code, 'RESIDENCY_TOURNAMENT_TARGET_CHANGED');
  }

  // Quote blockers, stale quotes, non-applied benefits and tampered totals fail closed.
  {
    const blocked = quote();
    blocked.eligible = false;
    blocked.blockers = [{ code: 'TARGET_ALREADY_STARTED' }];
    const result = resolve({ quote: blocked });
    assert.equal(result.state, 'REFUSED');
    if (result.state === 'REFUSED') assert.equal(result.code, 'RESIDENCY_TOURNAMENT_QUOTE_INELIGIBLE');

    const stale = quote();
    stale.evaluatedAt = new Date(NOW - 31_000).toISOString();
    const staleResult = resolve({ quote: stale });
    assert.equal(staleResult.state, 'REFUSED');
    if (staleResult.state === 'REFUSED') assert.equal(staleResult.code, 'RESIDENCY_TOURNAMENT_QUOTE_STALE');

    const none = quote();
    none.benefit = { kind: 'NONE', basePriceMinor: 200_000, discountMinor: 0, finalPriceMinor: 200_000, currency: 'RUB' };
    const noneResult = resolve({ quote: none });
    assert.equal(noneResult.state, 'REFUSED');
    if (noneResult.state === 'REFUSED') assert.equal(noneResult.code, 'RESIDENCY_TOURNAMENT_BENEFIT_NOT_APPLIED');

    const tampered = quote();
    assert.ok(tampered.benefit);
    tampered.benefit.finalPriceMinor = (tampered.benefit.finalPriceMinor ?? 0) + 1;
    const tamperedResult = resolve({ quote: tampered });
    assert.equal(tamperedResult.state, 'REFUSED');
    if (tamperedResult.state === 'REFUSED') assert.equal(tamperedResult.code, 'RESIDENCY_TOURNAMENT_QUOTE_MISMATCH');
  }

  // Existing attempts: never repriced, exact replay returns BOOKED, and a
  // pending payment is resumable without a second checkout.
  {
    const decision = resolve();
    assert.equal(decision.state, 'READY');
    if (decision.state !== 'READY') return;
    const baseAttempt: ResidencyTournamentAttempt = {
      _id: 't-1:client-1', tournamentId: 't-1', clientId: CLIENT_ID, exerciseId: 'exercise-1', studioId: 'studio-1',
      state: 'ADMITTED', generation: 1, idempotencyKey: 'fixture-key-0001', bookingId: null, payment: null,
      price: { baseAmountMinor: 200_000, discountMinor: 0, discountReason: 'Турнир', productId: null }
    };
    const mismatched = resolve({ attempt: baseAttempt });
    assert.equal(mismatched.state, 'CONFLICT');
    if (mismatched.state === 'CONFLICT') assert.equal(mismatched.code, 'RESIDENCY_TOURNAMENT_ATTEMPT_PRICE_MISMATCH');

    const booked = resolve({ attempt: { ...baseAttempt, state: 'CONFIRMED', bookingId: 'booking-1', price: decision.price } });
    assert.equal(booked.state, 'BOOKED');
    if (booked.state === 'BOOKED') assert.equal(booked.bookingId, 'booking-1');

    const pending = resolve({ attempt: { ...baseAttempt, state: 'PAYMENT_PENDING', price: decision.price,
      payment: { transactionId: 'transaction-1', paymentUrl: 'https://pay.example/transaction-1',
        toPayMinor: 100_000, expiresAt: null } } });
    assert.equal(pending.state, 'PAYMENT_PENDING');
    if (pending.state === 'PAYMENT_PENDING') {
      assert.equal(pending.toPayMinor, 100_000);
      assert.ok(pending.paymentUrl);
    }
  }

  // Deterministic binding: a retry of the same purchase/right/target/quote yields
  // the same digest, so a durable replay can be checked against it.
  {
    const first = resolve();
    const second = resolve();
    assert.equal(first.state, 'READY');
    assert.equal(second.state, 'READY');
    if (first.state === 'READY' && second.state === 'READY') {
      assert.equal(first.binding.bindingDigest, second.binding.bindingDigest);
      assert.equal(first.binding.quoteDigest, second.binding.quoteDigest);
    }
  }
}

void main().then(() => process.stdout.write('residency tournament booking: PASS\n')).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
