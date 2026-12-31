import type { Tournament } from './tournaments.types';

export const HOME_TENANT = 'local-padel';
export const DAY = 86_400_000;
export const moscowDate = (ms: number) => new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
export const homeDates = (now: number) =>
  Array.from({ length: 15 }, (_, i) => moscowDate(now + i * DAY));

type Row = Record<string, unknown>;
function record(x: unknown): Row | undefined {
  return x && typeof x === 'object' && !Array.isArray(x) ? x as Row : undefined;
}
function text(x: unknown) {
  if (typeof x === 'number' && Number.isFinite(x)) return String(x);
  if (typeof x === 'string' && x.trim() && x.length <= 240) return x.trim();
}
function named(x: unknown) {
  const item = record(x);
  if (item) return { id: text(item.id ?? item.uuid), name: text(item.name) };
}
function count(x: unknown) {
  if (x == null) return undefined;
  if (typeof x === 'string' && /^\d+$/.test(x)) x = Number(x);
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 10000)
    throw Error('SCHEDULE_COUNT');
  return x;
}

// Whitelist a public schedule projection. Never persist the response, clients, rosters,
// notes, credentials, pictures or financial data. LK2 retains its own eligibility rules.
export function projectExercises(payload: unknown, date: string, seen = new Set<string>(),
  tournaments?: Map<string, Row>) {
  const page = record(payload);
  const items = Array.isArray(payload) ? payload : page?.content ?? page?.items;
  if (!Array.isArray(items) || items.length >= 1000 ||
      (page && page.last !== true && page.totalPages == null) ||
      (page && page.last !== undefined && page.last !== true) ||
      (page?.totalPages === 0 && items.length > 0) ||
      (page?.totalPages === 1 && items.length === 0 && page.last !== true) ||
      (page?.totalPages != null && page.totalPages !== 1 && page.totalPages !== 0) ||
      (page?.totalElements != null && page.totalElements !== items.length) ||
      (page?.number != null && page.number !== 0)) throw Error('SCHEDULE_INCOMPLETE');
  return items.flatMap((item: unknown) => {
    const row = record(item);
    const id = text(row?.id);
    if (!row || !id || seen.has(id)) throw Error('SCHEDULE_ID');
    seen.add(id);
    const nestedType = named(row.exerciseType) ?? named(row.type);
    const type = { id: text(row.exerciseTypeId ?? row.typeId) ?? nestedType?.id,
      name: text(row.exerciseTypeName) ?? nestedType?.name };
    const direction = named(row.direction) ?? named({ id: row.directionId });
    if (['840', '2349'].includes(type.id ?? '') || ['840','2349'].includes(nestedType?.id ?? '')) return [];
    const marker = [type.name, direction?.name].join(' ');
    if (/персонал|индивидуал|закрыт|приват|private|personal|individual/iu.test(marker)) return [];
    const tournament = ['839', '1013'].includes(type.id ?? '') ||
      ['2617', '3284', '4769', '5278'].includes(direction?.id ?? '') ||
      /турнир|tournament/iu.test(marker);
    // Inspect nested cancellation flags before whitelisting the public columns.
    for (const fields of [row, record(row.booking), record(row.settings), record(row.metadata)]) {
      if (!fields) continue;
      for (const key of ['isPublic', 'isPublished']) {
        if (fields[key] === false) return [];
        if (fields[key] !== undefined && fields[key] !== true) throw Error('SCHEDULE_VISIBILITY');
      }
      for (const key of ['canceled', 'cancelled', 'isCancelled', 'isCanceled', 'cancelledFlag',
        'canceledFlag', 'archived', 'isArchived', 'isDeleted', 'deleted', 'isPrivate', 'hidden', 'isHidden']) {
        if (fields[key] === true || fields[key] === 1 || fields[key] === 'true') return [];
        if (fields[key] !== undefined && fields[key] !== false) throw Error('SCHEDULE_STATUS');
      }
      if (fields.cancelledAt || fields.canceledAt || fields.archivedAt || fields.deletedAt ||
          fields.cancellationDate || fields.cancellationTime) return [];
    }
    for (const status of [row.status, row.exerciseStatus, row.state, row.bookingStatus, row.booking_status]) {
      if (status == null) continue;
      const code = text(status)?.toUpperCase();
      if (code && ['CANCELED','CANCELLED','DELETED','ARCHIVED','COMPLETED','FINISHED','DRAFT',
        'CLOSED','DONE','RUNNING','IN_PROGRESS'].includes(code)) return [];
      if (tournament) {
        if (!openRegistration(code)) return [];
      } else if (!code || !['ACTIVE','SCHEDULED','CONFIRMED','REGISTRATION','PLANNED'].includes(code))
        throw Error('SCHEDULE_STATUS');
    }
    if (tournament) {
      // Only a bounded, public selection is passed to the existing CUP mapper.
      // Free text, private fields, payment metadata and participants stay out.
      const studio = named(row.studio);
      const person = record(Array.isArray(row.trainers) ? row.trainers[0] : row.trainer);
      tournaments?.set(id, { id, type, direction, studio, room: named(row.room),
        trainer: { displayName: text(person?.displayName ?? person?.fullName ?? person?.name) },
        timeFrom: text(row.timeFrom ?? row.startsAt), timeTo: text(row.timeTo ?? row.endsAt),
        maxClientsCount: count(row.maxClientsCount ?? row.maxPlayers ?? row.maxClients ?? row.capacity),
        clientsCount: count(row.clientsCount ?? row.participantsCount), status: text(row.status ?? row.state) });
      return [];
    }
    if (!type?.id && !type?.name && !direction?.name && !direction?.id) throw Error('SCHEDULE_TYPE');
    if (!/трен|групп|сплит|training|coach|split|group/iu.test(marker) &&
        !['605', '847', '963', '1208'].includes(type?.id ?? '')) return [];
    if (!type?.name && !direction?.name) throw Error('SCHEDULE_TITLE');
    // Only the level labels in a free-text name may leave the provider boundary.
    const labels = [row.name, row.title].flatMap(x => typeof x === 'string'
      ? Array.from(x.toUpperCase().matchAll(/(?:^|[^A-ZА-Я0-9+])([DCBA](?:\+)?)(?=$|[^A-ZА-Я0-9+])/gu), m => m[1])
      : []);
    const studio = named(row.studio);
    const timeFrom = text(row.timeFrom ?? row.startsAt);
    const timeTo = text(row.timeTo ?? row.endsAt);
    const instant = (s?: string): s is string => !!s && /T.*(Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));
    if (!studio?.name || !instant(timeFrom) || !instant(timeTo) ||
        Date.parse(timeFrom) >= Date.parse(timeTo) || moscowDate(Date.parse(timeFrom)) !== date)
      throw Error('SCHEDULE_EVENT');
    const person = record(Array.isArray(row.trainers) ? row.trainers[0] : undefined)
      ?? record(row.trainer) ?? record(row.coach) ?? record(row.master);
    const displayName = text(person?.displayName ?? person?.fullName ?? person?.name)
      ?? text([text(person?.firstName), text(person?.lastName)].filter(Boolean).join(' '));
    return [{
      id, name: Array.from(new Set(labels)).join(' '), timeFrom, timeTo, studio, type, direction, room: named(row.room),
      trainer: displayName ? { displayName } : undefined,
      maxClientsCount: count(row.maxClientsCount ?? row.maxClients ?? row.capacity),
      freePlaces: count(row.freePlaces ?? row.availablePlaces ?? row.openPlaces),
      clientsCount: count(row.clientsCount ?? row.bookedClientsCount ?? row.participantsCount)
    }];
  });
}

// All four public calendars must validate before a day is published. Identical cross-region
// rows are normal. Conflicting rows fail the whole day instead of mixing two versions.
export function mergeRegions(payloads: readonly unknown[], date: string, tournaments = new Map<string, Row>()) {
  if (payloads.length !== 4) throw Error('SCHEDULE_REGIONS');
  const unique = new Map<string, ReturnType<typeof projectExercises>[number]>();
  const excluded = new Set<string>();
  for (const payload of payloads) {
    const seen = new Set<string>();
    const dayTournaments = new Map<string, Row>();
    const events = projectExercises(payload, date, seen, dayTournaments);
    for (const [id, row] of dayTournaments) {
      seen.delete(id);
      if (excluded.has(id)) continue;
      if (unique.has(id) || (tournaments.has(id) &&
          JSON.stringify(tournaments.get(id)) !== JSON.stringify(row))) throw Error('SCHEDULE_CONFLICT');
      tournaments.set(id, row);
    }
    for (const event of events) {
      seen.delete(event.id);
      if (excluded.has(event.id)) continue;
      if (tournaments.has(event.id)) throw Error('SCHEDULE_CONFLICT');
      const prior = unique.get(event.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(event)) throw Error('SCHEDULE_CONFLICT');
      unique.set(event.id, event);
    }
    // A public row in one calendar can be cancelled or hidden in another.
    // Suppress it in both orders, including when a later region still lists it.
    for (const id of seen) {
      excluded.add(id);
      unique.delete(id);
      tournaments.delete(id);
    }
  }
  return [...unique.values()];
}

export type HomeScheduleDay = {
  _id: string;
  tenant_id: string;
  date?: string;
  refreshedAt?: number;
  exercises?: ReturnType<typeof projectExercises>;
  lease?: string;
  leaseUntil?: number;
  retryAfter?: number;
  tournaments?: ReturnType<typeof projectTournaments>;
};

export function openRegistration(raw: unknown) {
  return typeof raw === 'string' && ['REGISTRATION', 'ENROLLMENT', 'OPEN_REGISTRATION',
    'REG_OPEN', 'AVAILABLE', 'OPEN'].includes(raw.trim().toUpperCase());
}

export function projectTournaments(rows: readonly (Pick<Tournament, 'id' | 'name'> &
    Partial<Omit<Tournament, 'status'>> & { status: string; localOnly?: boolean })[], dates: readonly string[]) {
  return rows.flatMap(t => {
    const original = record(t.details?.sourceTournamentSnapshot);
    if (original?.isPublic === false || (original?.status && !openRegistration(original.status)) ||
        t.status !== 'REGISTRATION' || t.isPublic === false || !openRegistration(t.rawStatus ?? t.status) ||
        !t.startsAt || !Number.isFinite(Date.parse(t.startsAt)) ||
        !dates.includes(moscowDate(Date.parse(t.startsAt)))) return [];
    return [{
      localOnly: t.localOnly === true || (t.source === 'CUSTOM' && !t.sourceTournamentId),
      id: t.id, name: t.name, startsAt: t.startsAt, endsAt: t.endsAt, status: 'REGISTRATION',
      studioId: t.studioId, studioName: t.studioName, locationName: t.locationName,
      trainerName: t.trainerName, tournamentType: t.tournamentType, format: t.format,
      accessLevels: t.accessLevels?.filter(s => typeof s === 'string'),
      maxPlayers: t.maxPlayers, participantsCount: t.participantsCount, waitlistCount: t.waitlistCount
    }];
  });
}
