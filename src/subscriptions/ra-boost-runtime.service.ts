import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import {
  assertRaBoostPurchaseIntent, buildRaBoostAddOnContext, RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID,
  RaBoostAddOnContextInput, RaBoostPurchaseIntent, RaBoostReturnRecord
} from './ra-boost';
import { SubscriptionRuntimeContextService } from './subscription-runtime-context.service';
import { SubscriptionsRepository } from './subscriptions.repository';
import { normalizeRaBoostEvidence } from './ra-boost-writer-evidence';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(value);
const EVIDENCE = /^sha256:[a-f0-9]{64}$/;
const MAX_PROVIDER_AGE_MS = 30_000;

type RaBoostInstance = RaBoostAddOnContextInput['instance'];

export interface RaBoostRuntimeBinding {
  _id: string;
  tenantId: string;
  clientRefHash: string;
  purchaseKey: string;
  intent: RaBoostPurchaseIntent;
  payment: {
    status: 'PAID';
    transactionId: string;
    providerClientId: string;
    productId: string;
    amountMinor: number;
    currency: 'RUB';
    paidAt: string;
  } | null;
  instance: (RaBoostInstance & {
    instanceId: string;
    providerClientId: string;
    transactionId: string;
    observedAt: string;
  }) | null;
  writer?: { revision: number; createdAt: string; action: 'JOIN_GAME' | 'BOOK_GROUP_TRAINING' | 'BOOK_TOURNAMENT';
    stationId: string; directionId: number; typeId: number;
    sourceTransactionId: string | null; paymentDispatchStartedAt: string | null; repeatDispatchKey?: string | null; repeatCheckExpiresAt?: string | null;
    claim: { operationId: string; targetKey: string; claimedAt: string; visitsConsumed: number;
      priorBookingIds: string[]; priceEvidenceRef: string } | null;
  };
  receipt: (RaBoostReturnRecord & {
    bookingId: string;
    paymentRef: string;
    transactionId: string | null;
  }) | null;
}

function opaqueId(scope: string, parts: readonly string[]): string {
  return scope + ':' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function raBoostBindingKey(tenantId: string, clientRefHash: string, purchaseKey: string): string {
  return opaqueId('ra-boost-purchase', [tenantId, clientRefHash, purchaseKey]);
}

export function raBoostInstant(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function raBoostOperationId(id: string, activity: RaBoostPurchaseIntent['activity']): string {
  return opaqueId('ra-boost-return', [id, activity.bookingKind, activity.exerciseId, activity.startsAt]);
}

export function raBoostClaimTargetKey(row: RaBoostRuntimeBinding): string {
  const { exerciseId, startsAt } = row.intent.activity;
  return opaqueId('ra-boost-target', [row.tenantId, row.clientRefHash, exerciseId, startsAt]);
}

const closed = { checkoutAdmission: 'STOP', usageAdmission: 'STOP' } as const;

@Injectable()
export class RaBoostRuntimeService {
  constructor(
    private readonly runtime: SubscriptionRuntimeContextService,
    private readonly repository: SubscriptionsRepository,
    private readonly viva?: VivaAdminService
  ) {}

  async read(authorization: string | undefined, integrationToken: string | undefined, purchaseKey: string) {
    const actor = await this.runtime.authorizeRaBoostContext(authorization, integrationToken);
    const pending = { state: 'RECONCILE', ...closed } as const;
    if (!validId(purchaseKey)) return pending;
    const id = raBoostBindingKey(actor.tenantId, actor.clientRefHash, purchaseKey);
    const row = await this.repository.readRaBoostRuntimeBinding(id, actor.tenantId, actor.clientRefHash);
    if (!row || row._id !== id || row.tenantId !== actor.tenantId || row.clientRefHash !== actor.clientRefHash
      || row.purchaseKey !== purchaseKey || row.intent?.purchaseKey !== purchaseKey
      || row.intent.activity?.tenantId !== actor.tenantId
      || row.intent.activity?.providerClientId !== actor.providerClientId
      || row.intent.providerProductId !== RA_BOOST_PRODUCT_ID
      || row.intent.productAmountMinor !== RA_BOOST_AMOUNT_MINOR) return pending;

    try {
      assertRaBoostPurchaseIntent(row.intent);
    } catch {
      return pending;
    }
    const { receipt } = row;
    let { intent, instance, payment } = row;
    if (!receipt && row.writer && process.env.SUBSCRIPTIONS_RA_BOOST_RETURN_REFRESH_ENABLED === 'true') {
      const { sourceTransactionId, paymentDispatchStartedAt, claim } = row.writer;
      if (!this.viva || claim || !validId(sourceTransactionId) || !Number.isFinite(raBoostInstant(paymentDispatchStartedAt))) return pending;
      try {
        const fresh = normalizeRaBoostEvidence(await this.viva.readRaBoostReturnPurchase(actor.providerClientId, sourceTransactionId), {
          providerClientId: actor.providerClientId, transactionId: sourceTransactionId, intentCreatedAt: paymentDispatchStartedAt!
        });
        if ((payment && !isDeepStrictEqual(payment, fresh.payment))
          || (instance && (instance.instanceId !== fresh.instance.instanceId
            || !(raBoostInstant(instance.observedAt) <= raBoostInstant(fresh.instance.observedAt))))) return pending;
        ({ payment, instance } = fresh);
        intent = { ...intent, purchasedAt: payment.paidAt };
      } catch {
        return pending;
      }
    }
    const now = this.now();
    const paidAt = raBoostInstant(payment?.paidAt);
    const observedAt = raBoostInstant(instance?.observedAt);
    if (!payment || !instance || payment.status !== 'PAID' || !validId(payment.transactionId)
      || payment.providerClientId !== actor.providerClientId || instance.providerClientId !== actor.providerClientId
      || payment.productId !== RA_BOOST_PRODUCT_ID || instance.providerProductId !== RA_BOOST_PRODUCT_ID
      || payment.amountMinor !== RA_BOOST_AMOUNT_MINOR || payment.currency !== 'RUB'
      || raBoostInstant(intent.purchasedAt) !== paidAt || !(paidAt <= observedAt && observedAt <= now)
      || !validId(instance.instanceId) || instance.transactionId !== payment.transactionId
      || instance.purchasedAt !== payment.paidAt) return pending;

    const { exerciseId, startsAt, bookingKind } = intent.activity;
    const activity = {
      tenantId: actor.tenantId, providerClientId: actor.providerClientId, exerciseId, startsAt, bookingKind
    };
    if (!validId(activity.exerciseId) || !Number.isFinite(raBoostInstant(activity.startsAt))
      || !['GAME', 'GROUP_TRAINING', 'TOURNAMENT'].includes(activity.bookingKind)) return pending;
    const operationId = raBoostOperationId(id, activity);
    if (receipt && (receipt.operationId !== operationId || receipt.purchaseKey !== purchaseKey
      || receipt.tenantId !== actor.tenantId || receipt.providerClientId !== actor.providerClientId
      || receipt.exerciseId !== activity.exerciseId || receipt.bookingKind !== activity.bookingKind
      || receipt.startsAt !== activity.startsAt || !validId(receipt.returnKey)
      || !validId(receipt.bookingId) || !validId(receipt.paymentRef)
      || (receipt.transactionId !== null && !validId(receipt.transactionId))
      || !(paidAt <= raBoostInstant(receipt.recordedAt) && raBoostInstant(receipt.recordedAt) <= now))) return pending;

    if (receipt) {
      // A receipt attests the earlier operation. Reading it does not attest a
      // current right and must not require a second checkout or a fresh snapshot.
      return {
        state: 'REPLAYED', ...closed, operationId,
        receipt: { bookingId: receipt.bookingId, paymentRef: receipt.paymentRef, transactionId: receipt.transactionId }
      } as const;
    }
    if (now - observedAt > MAX_PROVIDER_AGE_MS
      || (instance.anchorEvidenceRef !== null && !EVIDENCE.test(instance.anchorEvidenceRef))
      || !['ACTIVE', 'PENDING_ACTIVATION', 'FROZEN', 'EXPIRED', 'REFUNDED', 'CANCELLED',
        'CANCELLED_PRE_ACTIVATION', 'REVOKED'].includes(instance.state)) return pending;

    let context: ReturnType<typeof buildRaBoostAddOnContext>;
    try {
      context = buildRaBoostAddOnContext({
        now: new Date(now).toISOString(),
        paymentConfirmed: true,
        instance,
        existingRights: [],
        intent: { ...intent, activity },
        request: { ...activity, operationId }
      });
    } catch {
      return pending;
    }
    // The local snapshot covers this issued instance, not the buyer's full rights.
    // RB-05 requires the separate authority route. Expose no purchase verdict or usage command here.
    const { repeatPurchase: _repeatPurchase, ...readback } = context;
    return { state: 'OBSERVED', ...closed, operationId, context: readback, receipt: null } as const;
  }

  protected now(): number {
    return Date.now();
  }
}
