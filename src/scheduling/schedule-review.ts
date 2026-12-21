import type { ScheduleDayView, ScheduleOccurrenceView } from './scheduling.types';
import { Interval, overlaps, VivaGrid } from './viva-grid';

type Source = 'CUP' | 'VIVA' | 'LUNDA';
type IntervalIssue = Interval & { kind: 'overlap' | 'offer'; sources: Source[] };
export type ReviewIssue = IntervalIssue |
  (Interval & {kind:'hold';availability:import('./booking-card').Availability}) |
  { kind: 'unavailable' | 'closures' | 'rentals' | 'stale'; source: Source; courtId?: string } |
  (Interval & { kind: 'roster' | 'payment'; eventId: string });

// No provider IDs, customer details or reservation commands in the review queue.
export function reviewIssues(viva: VivaGrid, local: ScheduleOccurrenceView[],
  lunda: ScheduleDayView['lunda']): ReviewIssue[] {
  const issues: ReviewIssue[] = [];
  if (!viva.available) issues.push({ kind: 'unavailable', source: 'VIVA' });
  else if (!viva.closuresVerified) issues.push({ kind: 'closures', source: 'VIVA' });
  else if (viva.stale) issues.push({ kind: 'stale', source: 'VIVA' });
  if (lunda && !lunda.available) issues.push({ kind: 'unavailable', source: 'LUNDA' });
  else if (viva.available && viva.closuresVerified && !viva.stale) {
    for (const courtId of viva.unverifiedCourts) issues.push({ kind: 'rentals', courtId, source: 'VIVA' });
  }

  const intervals: IntervalIssue[] = [];
  for (const {courtId, startMinute, durationMinutes, sources} of viva.conflicts) {
    intervals.push({kind:'overlap', courtId, startMinute, durationMinutes,
      sources: sources[0] === 'CUP' ? ['CUP','VIVA'] : ['VIVA','VIVA']});
  }
  for (const {courtId, startMinute, durationMinutes, source} of lunda?.intersections ?? []) {
    intervals.push({kind:'overlap', courtId, startMinute, durationMinutes, sources:[source,'LUNDA']});
  }
  for (const offer of viva.offerConflicts) {
    const sources: Source[] = [];
    if (local.some(o => overlaps(o, offer))) sources.push('CUP');
    if ([...viva.busy, ...viva.conflicts].some(o => overlaps(o, offer))) sources.push('VIVA');
    if (lunda?.busy.some(o => overlaps(o, offer))) sources.push('LUNDA');
    intervals.push({...offer, kind:'offer', sources});
  }

  // Join adjacent fragments only when the reason and the providers agree.
  const groups = new Map<string, IntervalIssue[]>();
  for (const item of intervals.sort((a,b) => a.startMinute - b.startMinute)) {
    const key = [item.courtId,item.kind,...item.sources].join('/');
    const group = groups.get(key) ?? [];
    const last = group[group.length - 1];
    if (last && last.startMinute + last.durationMinutes >= item.startMinute) {
      last.durationMinutes = Math.max(last.durationMinutes, item.startMinute + item.durationMinutes - last.startMinute);
    } else group.push(item);
    groups.set(key,group);
  }
  issues.push(...[...groups.values()].flat().sort((a,b) =>
    a.startMinute - b.startMinute || a.courtId.localeCompare(b.courtId)));
  for (const item of local) {
    if (item.issueType) issues.push({ kind: item.issueType, eventId: item.id, courtId: item.courtId,
      startMinute: item.startMinute, durationMinutes: item.durationMinutes });
  }
  return issues;
}
