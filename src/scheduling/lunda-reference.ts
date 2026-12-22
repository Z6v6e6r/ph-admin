import type { ScheduleOccurrence } from './scheduling.types';

// Keep the provider reference paired with the exact row version read by the store.
// Never make it an enumerable field of an occurrence, a public view or a receipt.
const references = new WeakMap<ScheduleOccurrence, string>();

const placeholderProofs = new WeakMap<ScheduleOccurrence, string>();

export function rememberLunda<T extends ScheduleOccurrence>(row: T, uid?: string, proof?: string): T {
  if (typeof uid === 'string' && uid) references.set(row, uid);
  if (proof !== undefined) placeholderProofs.set(row, proof);
  return row;
}

export function lundaReference(row: ScheduleOccurrence) {
  return references.get(row);
}

export function lundaProof(row: ScheduleOccurrence) {
  return placeholderProofs.get(row);
}
