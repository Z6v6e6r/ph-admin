import {
  RESIDENCY_FPR_APPROVED_EVENT_TYPE_SETS
} from '../subscriptions/residency-booking-policy';

export const RESIDENCY_FPR_BOOKING_GATE = 'SUBSCRIPTIONS_RESIDENCY_FPR_BOOKING_ENABLED';

export interface ResidencyFprAdmission {
  revision: number;
  selector: string;
  baseMinor: number;
  priceMinor: number;
}

export function parseResidencyFprAdmission(value: unknown): ResidencyFprAdmission | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { revision, selector, baseMinor, priceMinor } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 4 || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || typeof selector !== 'string'
    || !RESIDENCY_FPR_APPROVED_EVENT_TYPE_SETS.some(set => set.some(approved => approved === selector))
    || typeof baseMinor !== 'number' || !Number.isSafeInteger(baseMinor) || baseMinor <= 0 || baseMinor > 2_000_000
    || typeof priceMinor !== 'number' || !Number.isSafeInteger(priceMinor) || priceMinor !== Math.round(baseMinor / 2)) return null;
  return { revision, selector, baseMinor, priceMinor };
}
