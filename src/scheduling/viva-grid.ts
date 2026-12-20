import type { VivaSlot, ZavidovoSnapshot } from '../integrations/viva/zavidovo-schedule';
import type { ScheduleOccurrenceView, ScheduleResource } from './scheduling.types';

export type Interval = Pick<VivaSlot, 'courtId' | 'startMinute' | 'durationMinutes'>;
export type VivaGrid = {
  mode: 'review' | 'primary';
  coverage: 'published' | 'admin';
  upcomingDays: string[];
  available: boolean;
  checkedAt: string | null;
  busy: VivaSlot[];
  conflicts: (Interval & { sources: string[] })[];
  exerciseCount: number;
  rentalStarts: Interval[];
  unverifiedCourts: string[];
};

export function overlaps(a: Interval, b: Interval) {
  return a.courtId === b.courtId && a.startMinute < b.startMinute + b.durationMinutes &&
    b.startMinute < a.startMinute + a.durationMinutes;
}

// One segment per occupied minute range. CUP cards keep their original extent and identity.
// Overlaps remain observable even when a Viva exercise is completely hidden under a CUP card.
export function vivaGrid(resources: ScheduleResource[], local: ScheduleOccurrenceView[], snapshot: ZavidovoSnapshot | null,
  upcomingDays: string[], primary: boolean, publicOnly: boolean, date: string): VivaGrid {
  const rows = snapshot?.slots;
  const grid: VivaGrid = {
    coverage: publicOnly ? 'published' : 'admin',
    mode: primary && !publicOnly && !upcomingDays.length ? 'primary' : 'review', upcomingDays,
    available: !!rows, checkedAt: snapshot?.checkedAt ?? null,
    busy: [], conflicts: [], exerciseCount: rows?.length ?? 0, rentalStarts: [],
    unverifiedCourts: snapshot?.unverifiedCourts ?? []
  };
  if (!rows) return grid;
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
        grid.conflicts.push({ ...part, sources });
        for (const item of internal) {
          item.vivaOverlap = true;
        }
      }
      if (!internal.length) {
        grid.busy.push({ ...part, kind: external.length > 1 ? 'busy' : external[0].kind });
      }
    }
  }
  if (grid.mode === 'primary' && snapshot) {
    const now = Date.now();
    const midnight = Date.parse(date + 'T00:00:00+03:00');
    const blocked = [...rows, ...local];
    for (const offer of snapshot.offers) {
      if (midnight + offer.startMinute * 60000 <= now || grid.unverifiedCourts.includes(offer.courtId)) continue;
      let durationMinutes = offer.durationMinutes;
      for (const item of blocked) {
        if (overlaps(offer, item)) {
          durationMinutes = Math.min(durationMinutes, Math.floor((item.startMinute - offer.startMinute) / 30) * 30);
        }
      }
      if (durationMinutes >= 30) grid.rentalStarts.push({ ...offer, durationMinutes });
    }
    grid.rentalStarts.sort((a,b) => a.startMinute - b.startMinute || a.courtId.localeCompare(b.courtId));
  }
  return grid;
}
