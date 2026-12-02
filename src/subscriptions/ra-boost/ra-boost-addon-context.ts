import {
  RA_BOOST_ACTIVATION_DAYS, RA_BOOST_ADDON_ADAPTER_ID, RA_BOOST_ADDON_COMPATIBILITY,
  RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VALIDITY_DAYS, RA_BOOST_VISITS
} from './ra-boost-addon-binding';
import { evaluateRaBoostRepeatPurchase, type RaBoostRightFacts, type Rb05Verdict } from './ra-boost-repeat-purchase';
import {
  resolveRaBoostActivityReturn, resolveRaBoostLifecycle,
  type RaBoostAnchorProvenance, type RaBoostInstanceState, type RaBoostLifecycle,
  type RaBoostPurchaseIntent, type RaBoostReturnRecord, type RaBoostReturnRequest,
  type RaBoostReturnVerdict
} from './ra-boost-sequential-purchase';

/**
 * Single read-only answer CUP gives LK1/Node-RED about the RA Boost add-on.
 * It is a pure projection: no write, no provider call, no publication.
 */

export const RA_BOOST_ADDON_CONTEXT_KIND = 'RA_BOOST_ADD_ON_CONTEXT' as const;

export interface RaBoostAddOnContextInput {
  now: string;
  paymentConfirmed: boolean;
  instance: {
    providerProductId: string;
    state: RaBoostInstanceState;
    purchasedAt: string;
    activeFrom: string | null;
    activeTo: string | null;
    /** Provenance of activeFrom/activeTo; only a provider read-back is trusted. */
    anchorProvenance: RaBoostAnchorProvenance | null;
    /** Reference of the read-back the anchors came from. */
    anchorEvidenceRef: string | null;
    visitsTotal: number;
    visitsConsumed: number;
  };
  existingRights: readonly RaBoostRightFacts[];
  repeatPurchaseOption?: Parameters<typeof evaluateRaBoostRepeatPurchase>[0]['option'];
  intent: RaBoostPurchaseIntent | null;
  request: RaBoostReturnRequest | null;
  returns?: readonly RaBoostReturnRecord[];
}

export interface RaBoostAddOnContext {
  schemaVersion: 1;
  contextKind: typeof RA_BOOST_ADDON_CONTEXT_KIND;
  adapterId: typeof RA_BOOST_ADDON_ADAPTER_ID;
  capabilityDigest: `sha256:${string}`;
  providerProductId: string;
  observedAt: string;
  terms: {
    amountMinor: number;
    validityDays: number;
    visits: number;
    activationDays: number;
    usageUnitsPerBooking: 1;
    productChargeOnReturnMinor: 0;
    participationPricing: 'SEPARATE_BEST_PRICE';
  };
  lifecycle: RaBoostLifecycle;
  repeatPurchase: Rb05Verdict;
  activityReturn: RaBoostReturnVerdict | null;
}

export function buildRaBoostAddOnContext(input: RaBoostAddOnContextInput): RaBoostAddOnContext {
  if (input.instance.providerProductId !== RA_BOOST_PRODUCT_ID) {
    throw new Error('RA_BOOST_CONTEXT_PRODUCT_MISMATCH');
  }
  const lifecycle = resolveRaBoostLifecycle({
    paymentConfirmed: input.paymentConfirmed,
    purchasedAt: input.instance.purchasedAt,
    now: input.now,
    instanceState: input.instance.state,
    visitsTotal: input.instance.visitsTotal,
    visitsConsumed: input.instance.visitsConsumed,
    activeFrom: input.instance.activeFrom,
    activeTo: input.instance.activeTo,
    anchorProvenance: input.instance.anchorProvenance,
    anchorEvidenceRef: input.instance.anchorEvidenceRef
  });
  const activityReturn = input.intent && input.request
    ? resolveRaBoostActivityReturn({
      intent: input.intent, lifecycle, request: input.request, returns: input.returns
    })
    : null;
  return {
    schemaVersion: 1,
    contextKind: RA_BOOST_ADDON_CONTEXT_KIND,
    adapterId: RA_BOOST_ADDON_ADAPTER_ID,
    capabilityDigest: RA_BOOST_ADDON_COMPATIBILITY.capabilityDigest,
    providerProductId: RA_BOOST_PRODUCT_ID,
    observedAt: new Date(Date.parse(input.now)).toISOString(),
    terms: {
      amountMinor: RA_BOOST_AMOUNT_MINOR,
      validityDays: RA_BOOST_VALIDITY_DAYS,
      visits: RA_BOOST_VISITS,
      activationDays: RA_BOOST_ACTIVATION_DAYS,
      usageUnitsPerBooking: 1,
      productChargeOnReturnMinor: 0,
      participationPricing: 'SEPARATE_BEST_PRICE'
    },
    lifecycle,
    repeatPurchase: evaluateRaBoostRepeatPurchase({
      rights: input.existingRights, now: input.now, option: input.repeatPurchaseOption
    }),
    activityReturn
  };
}
