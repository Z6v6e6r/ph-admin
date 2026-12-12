import { RESIDENCY_FPR_EVENT_TYPES } from '../subscriptions/residency-booking-policy';

/**
 * Default-off admission for the historical FPR booking gate. The parser accepts exactly the
 * four reviewed fields for revision 1 and the approved Variant B selector, and requires an
 * exact half price. Variant A selectors, mixed lists, 7291:2572 and every near miss parse to
 * null. The env gate itself is never enabled by this module.
 */
export const RESIDENCY_FPR_BOOKING_GATE = 'SUBSCRIPTIONS_RESIDENCY_FPR_BOOKING_ENABLED';

export interface ResidencyFprAdmission {
  revision: 1;
  selector: string;
  baseMinor: number;
  priceMinor: number;
}

export function parseResidencyFprAdmission(value: unknown): ResidencyFprAdmission | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  if (Object.keys(value).length !== 4) return null;
  const { revision, selector, baseMinor, priceMinor } = value as Record<string, unknown>;
  if (revision !== 1
    || typeof selector !== 'string' || !RESIDENCY_FPR_EVENT_TYPES.some(approved => approved === selector)
    || typeof baseMinor !== 'number' || !Number.isSafeInteger(baseMinor) || baseMinor <= 0 || baseMinor > 2_000_000
    || baseMinor % 2 !== 0
    || typeof priceMinor !== 'number' || !Number.isSafeInteger(priceMinor) || priceMinor !== baseMinor / 2) return null;
  return { revision: 1, selector, baseMinor, priceMinor };
}
