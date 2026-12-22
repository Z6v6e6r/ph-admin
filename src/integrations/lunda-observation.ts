// Some ordinary unpaid bookings have a list timestamp 1–3 ms after the detail.
// This exception is for read-only observation, never for import, ownership or writes.
// Callers independently validate both UTC revisions and keep the detail revision.
export function matchesUnpaidObservation(
  row: Record<string, unknown>, item: Record<string, unknown>, knownCourt: (uid:string)=>boolean
) {
  const millis = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
  if (typeof row.updatedAt !== 'string' || typeof item.updatedAt !== 'string' ||
      !millis.test(row.updatedAt) || !millis.test(item.updatedAt)) return false;
  const lag = Date.parse(row.updatedAt) - Date.parse(item.updatedAt);
  if (!(lag >= 1 && lag <= 3) || row.uid !== item.uid || row.status !== item.status ||
      (row.status !== 'NOT_PAID' && row.status !== 'CANCELLED') ||
      row.placeholder !== false || item.placeholder !== false || row.externalId != null || item.externalId != null ||
      row.payedSum !== 0 || item.payedSum !== 0 || item.forSplitGame !== false ||
      !Array.isArray(item.payments) || item.payments.length ||
      !Array.isArray(item.slots) || item.slots.length !== 1) return false;
  const slot = item.slots[0];
  if (typeof slot?.courtUid !== 'string' || !knownCourt(slot.courtUid) ||
      !Number.isInteger(slot.duration) || slot.duration <= 0 || slot.duration > 1440 ||
      typeof row.begin !== 'string' || row.begin !== slot.begin ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00$/.test(row.begin)) return false;
  const start = Date.parse(row.begin + 'Z');
  return Number.isFinite(start) && new Date(start).toISOString().startsWith(row.begin) &&
    row.end === new Date(start + slot.duration * 60000).toISOString().slice(0,19);
}
