import type { VivaSlot, ZavidovoSnapshot } from '../integrations/viva/zavidovo-schedule';
import type { ScheduleOccurrenceView, ScheduleResource } from './scheduling.types';

export type Interval = Pick<VivaSlot, 'courtId' | 'startMinute' | 'durationMinutes'>;
export type VivaGrid = {
  mode: 'review' | 'primary';
  coverage: 'published' | 'admin';
  upcomingDays: string[];
  available: boolean;
  checkedAt: string | null;
  stale?: boolean;
  busy: VivaSlot[];
  conflicts: (Interval & { sources: string[]; closed?: boolean })[];
  exerciseCount: number;
  closuresVerified: boolean;
  reviewStarts: Interval[];
  offerConflicts: Interval[];
  rentalStarts: Interval[];
  unverifiedCourts: string[];
  closedAllDay?: string[];
};

export function overlaps(a: Interval, b: Interval) {
  return a.courtId === b.courtId && a.startMinute < b.startMinute + b.durationMinutes &&
    b.startMinute < a.startMinute + a.durationMinutes;
}

// Only confirmed technical closures can cover the entire 11:00–23:00 Moscow workday.
// Joining intervals by their running end preserves even a one-minute gap.
function closedForDay(courtId: string, closures: VivaSlot[]) {
  let end = 660;
  const rows = closures.filter(x=>x.courtId===courtId && x.kind==='closure');
  for (const row of rows.sort((a,b)=>a.startMinute-b.startMinute)) {
    if (row.startMinute > end) break;
    end = Math.max(end,row.startMinute+row.durationMinutes);
  }
  return end >= 1380;
}

// One segment per occupied minute range. CUP cards keep their original extent and identity.
// Overlaps remain observable even when a Viva exercise is completely hidden under a CUP card.
export function vivaGrid(resources: ScheduleResource[], local: ScheduleOccurrenceView[], snapshot: ZavidovoSnapshot | null,
  upcomingDays: string[], primary: boolean, publicOnly: boolean, date: string,
  lunda?: { available: boolean; busy: Interval[] }): VivaGrid {
  const rows = snapshot ? [...snapshot.slots, ...(snapshot.closures ?? [])] : null;
  const grid: VivaGrid = {
    coverage: publicOnly ? 'published' : 'admin',
    mode: primary && !publicOnly && !upcomingDays.length ? 'primary' : 'review', upcomingDays,
    available: !!rows, checkedAt: snapshot?.checkedAt ?? null,
    busy: [], conflicts: [], exerciseCount: snapshot?.slots.length ?? 0, rentalStarts: [],
    closuresVerified: Array.isArray(snapshot?.closures), reviewStarts: [], offerConflicts: [],
    unverifiedCourts: lunda?.available === false ? resources.map(c => c.id) : snapshot?.unverifiedCourts ?? []
  };
  if (!rows) return grid;
  const age = Date.now() - Date.parse(grid.checkedAt ?? '');
  if (!Number.isFinite(age) || age < 0 || age > 60000) {
    grid.stale = true;
    grid.unverifiedCourts = resources.map(r => r.id);
  }
  for (const { id: courtId } of resources) {
    const cup = local.filter(x => x.courtId === courtId);
    const viva = rows.filter(x => x.courtId === courtId);
    const edges = new Set<number>();
    for (const i of [...cup, ...viva]) {
      edges.add(i.startMinute);
      edges.add(i.startMinute + i.durationMinutes);
    }
    const sorted = [...edges].sort((a,b) => a - b);
    for (let n = 1; n < sorted.length; n++) {
      const startMinute = sorted[n - 1];
      const part = { courtId, startMinute, durationMinutes: sorted[n] - startMinute };
      const external = viva.filter(x => overlaps(x, part));
      if (!external.length) continue;
      const internal = cup.filter(x => overlaps(x, part));
      if (internal.length || external.length > 1) {
        const sources = internal.length ? ['CUP', 'VIVA'] : ['VIVA', 'VIVA'];
        grid.conflicts.push({ ...part, sources, ...(external.some(x => x.kind === 'closure') ? { closed: true } : {}) });
        for (const item of internal) {
          item.vivaOverlap = true;
        }
      }
      if (!internal.length) {
        const kind = external.some(x => x.kind === 'closure') ? 'closure' : external.length > 1 ? 'busy' : external[0].kind;
        grid.busy.push({ ...part, kind, activity: external.length === 1 ? external[0].activity : undefined });
      }
    }
  }
  if (grid.closuresVerified && snapshot && !publicOnly) {
    const starts = grid.mode === 'primary' ? grid.rentalStarts : grid.reviewStarts;
    const now = Date.now();
    const midnight = Date.parse(date + 'T00:00:00+03:00');
    const blocked = [...rows, ...local, ...(lunda?.busy ?? [])];
    for (const offer of snapshot.offers) {
      if (midnight + offer.startMinute * 60000 <= now || grid.unverifiedCourts.includes(offer.courtId)) continue;
      const firstSlot = { ...offer, durationMinutes: 30 };
      if (blocked.some(item => overlaps(firstSlot, item))) grid.offerConflicts.push(firstSlot);
      let durationMinutes = offer.durationMinutes;
      for (const item of blocked) {
        if (overlaps(offer, item)) {
          durationMinutes = Math.min(durationMinutes, Math.floor((item.startMinute - offer.startMinute) / 30) * 30);
        }
      }
      if (durationMinutes >= 30) starts.push({ ...offer, durationMinutes });
    }
    starts.sort((a,b) => a.startMinute - b.startMinute || a.courtId.localeCompare(b.courtId));
  }
  // Classify only after enforcing all availability gates. Never turn a failed search
  // into a start or suppress an overlap / a contradiction with an actual offer.
  if (!lunda && !publicOnly && grid.mode==='review' && !grid.stale && snapshot?.closures) {
    const closures = snapshot.closures;
    const closed = resources.map(r=>r.id).filter(id=>closedForDay(id,closures));
    grid.closedAllDay = closed;
    grid.unverifiedCourts = grid.unverifiedCourts.filter(id=>!closed.includes(id));
  }
  return grid;
}
