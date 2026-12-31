import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  Tournament,
  TournamentParticipant,
  TournamentPaymentStatus,
  TournamentStatus
} from '../../tournaments/tournaments.types';
import { VivaAdminService } from './viva-admin.service';
import {
  VivaReferenceCacheDiagnostics,
  VivaReferenceCacheService,
  VivaReferenceCacheType
} from './viva-reference-cache.service';
import { VivaRequestGovernorService } from './viva-request-governor.service';

interface VivaEntitySummary {
  id: string;
  name?: string;
  avatarUrl?: string | null;
}

interface VivaExerciseTypeResolution {
  id?: string;
  name?: string;
}

const activeBookingId = Symbol("active Viva booking ID");
type VivaRawRecord = Record<string, unknown> & { [activeBookingId]?: string };
// The historical 83 recovery baseline predates the optional booking identity on the shared
// participant contract, so this closure file keeps the widened shape locally. Type-only.
type MediaRecoveryParticipant = TournamentParticipant & { vivaBookingId?: string };

// This direction also belongs to the tournament category in Viva's catalog,
// but existing exercises retain their original closed category.
const CORPORATE_TOURNAMENT_DIRECTION_ID = '6078';
const CLOSED_EXERCISE_TYPE_ID = '840';
const CORPORATE_EXERCISE_TYPE_ID = '2349';
const CORPORATE_TOURNAMENT_DIRECTION_NAMES = new Set([
  'вск турнир',
  'предприниматели-патриоты турнир',
  'пулково турнир'
]);

const VIVA_TOURNAMENT_DATE_FAN_IN_STUDIO_IDS_BY_WIDGET: Readonly<
  Record<string, readonly string[]>
> = {
  iSkq6G: ['1ea77cbf-bc36-49a1-96d6-f35c216a409b']
};

// Viva omits these clubs from both the network calendar and the network day list.
// Their calendars require singular studioId, even when /studios includes both.
const HOME_STUDIOS = {
  Lyubertsy: '0ee051b1-53e2-443f-941c-9168e7b22245',
  Zavidovo: '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9'
} as const;
const VIVA_TOURNAMENT_STUDIO_CALENDARS: Readonly<Record<string, readonly string[]>> = {
  iSkq6G: [HOME_STUDIOS.Lyubertsy, HOME_STUDIOS.Zavidovo]
};

@Injectable()
export class VivaTournamentsService {
  private readonly logger = new Logger(VivaTournamentsService.name);
  private readonly apiBaseUrl =
    this.normalizeBaseUrl(process.env.VIVA_END_USER_API_BASE_URL) ||
    this.normalizeBaseUrl(process.env.VIVA_ADMIN_API_BASE_URL) ||
    'https://api.vivacrm.ru';
  private readonly endUserUserAgent =
    this.normalizeString(process.env.VIVA_END_USER_USER_AGENT)
    ?? 'PadlHub-LK-Tournament-Refresh/1.0';
  private readonly widgetIds = this.resolveWidgetIds();
  private readonly exerciseTypeIds = this.readStringListEnv(
    'VIVA_TOURNAMENT_EXERCISE_TYPE_IDS',
    ['839', '1013']
  );
  private readonly lookaheadDays = this.readPositiveNumberEnv(
    'VIVA_TOURNAMENT_LOOKAHEAD_DAYS',
    45
  );
  private readonly requestTimeoutMs = this.readPositiveNumberEnv(
    'VIVA_END_USER_TIMEOUT_MS',
    5000
  );
  private readonly governorEnabled = this.readBooleanEnv('VIVA_GOVERNOR_ENABLED', false);
  private readonly profilePreloadEnabled = this.readBooleanEnv(
    'VIVA_TOURNAMENT_PROFILE_PRELOAD_ENABLED',
    false
  );

  constructor(
    @Optional() private readonly vivaAdminService?: VivaAdminService,
    @Optional() private readonly vivaRequestGovernor?: VivaRequestGovernorService,
    @Optional() private readonly vivaReferenceCache?: VivaReferenceCacheService
  ) {}

  getReferenceCacheDiagnostics(): VivaReferenceCacheDiagnostics | {
    enabled: false;
    reason: string;
  } {
    if (!this.vivaReferenceCache) {
      return {
        enabled: false,
        reason: 'VivaReferenceCacheService is not registered'
      };
    }
    return this.vivaReferenceCache.getDiagnostics();
  }

  getRequestGovernorDiagnostics(): ({
    enabled: boolean;
  } & ReturnType<VivaRequestGovernorService['getDiagnostics']>) | {
    enabled: false;
    reason: string;
  } {
    if (!this.vivaRequestGovernor) {
      return {
        enabled: false,
        reason: 'VivaRequestGovernorService is not registered'
      };
    }
    return {
      enabled: this.governorEnabled,
      ...this.vivaRequestGovernor.getDiagnostics()
    };
  }

  async listTournaments(options?: {
    date?: string;
    from?: string;
    to?: string;
    includePast?: boolean;
  }): Promise<Tournament[] | null> {
    if (this.widgetIds.length === 0) {
      return null;
    }

    const deduplicated = new Map<string, Tournament>();
    let loadedAtLeastOneWidget = false;
    const requestedDate = this.normalizeDateKey(options?.date);
    const widgetIds = requestedDate
      ? [...this.widgetIds].sort((left, right) =>
          Number(Boolean(VIVA_TOURNAMENT_DATE_FAN_IN_STUDIO_IDS_BY_WIDGET[left]))
          - Number(Boolean(VIVA_TOURNAMENT_DATE_FAN_IN_STUDIO_IDS_BY_WIDGET[right]))
        )
      : this.widgetIds;

    for (const widgetId of widgetIds) {
      try {
        const tournaments = await this.loadTournaments(widgetId, options);
        loadedAtLeastOneWidget = true;
        tournaments.forEach((tournament) => {
          deduplicated.set(tournament.id, tournament);
        });
      } catch (error) {
        this.logger.warn(
          `Failed to load Viva tournaments for widget ${widgetId}: ${String(error)}`
        );
        // Any failed network leg also discards its club calendars. Never let
        // another widget alone replace the snapshot when these clubs are missing.
        if (requestedDate || VIVA_TOURNAMENT_STUDIO_CALENDARS[widgetId]) {
          return null;
        }
      }
    }

    if (!loadedAtLeastOneWidget) {
      return null;
    }

    return this.sortTournaments(Array.from(deduplicated.values()));
  }

  async findTournamentById(id: string): Promise<Tournament | null> {
    const normalizedId = this.normalizeString(id);
    if (!normalizedId || this.widgetIds.length === 0) {
      return null;
    }

    for (const widgetId of this.widgetIds) {
      const detailed = await this.loadTournamentDetails(normalizedId, widgetId);
      if (detailed) {
        return detailed;
      }
    }

    const tournaments = await this.listTournaments();
    const fallback =
      tournaments?.find(
        (tournament) => tournament.id === normalizedId || tournament.exerciseId === normalizedId
      ) ?? null;
    if (!fallback) {
      return null;
    }

    const relatedByWidget = await Promise.all(
      this.widgetIds.map((widgetId) => this.fetchRelatedParticipantRecords(normalizedId, widgetId))
    );
    const related = relatedByWidget.flat();
    const participants = this.resolveParticipants({
      clients: related,
      participants: related,
      registrations: related
    });
    if (participants.length === 0) {
      return fallback;
    }

    return {
      ...fallback,
      participants,
      participantsCount: participants.length
    };
  }

  async createTournamentBooking(input: {
    exerciseId?: string;
    phone?: string;
    name?: string;
    comment?: string;
    authorizationHeader?: string;
  }): Promise<boolean> {
    const exerciseId = this.normalizeString(input.exerciseId);
    const phone = this.readPhone(input.phone);
    if (this.widgetIds.length === 0 || !exerciseId || !phone) {
      return false;
    }

    const payload = {
      exerciseId,
      clientPhone: phone,
      phone,
      clientName: this.normalizeString(input.name) ?? phone,
      name: this.normalizeString(input.name) ?? phone,
      comment: this.normalizeString(input.comment) ?? null,
      marketingAttribution: {}
    };
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(input.authorizationHeader ? { Authorization: input.authorizationHeader } : {}),
      Origin: 'https://padlhub.ru',
      Referer: 'https://padlhub.ru/'
    };
    for (const widgetId of this.widgetIds) {
      const paths = [
        `/end-user/api/v1/${encodeURIComponent(widgetId)}/exercises/${encodeURIComponent(exerciseId)}/bookings`,
        `/api/v1/exercises/${encodeURIComponent(exerciseId)}/bookings`
      ];
      for (const path of paths) {
        try {
          const response = await fetch(new URL(path, `${this.apiBaseUrl}/`).toString(), {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: this.buildAbortSignal()
          });
          if (response.ok) {
            return true;
          }
          this.logger.warn(
            `Viva booking request failed for ${exerciseId}: ${response.status} ${response.statusText}`
          );
        } catch (error) {
          this.logger.warn(`Viva booking request failed for ${exerciseId}: ${String(error)}`);
        }
      }
    }

    return false;
  }

  private async loadTournaments(
    widgetId: string,
    options?: {
      date?: string;
      from?: string;
      to?: string;
      includePast?: boolean;
    }
  ): Promise<Tournament[]> {
    const requestedDate = this.normalizeDateKey(options?.date);
    const today = this.toDateKey(new Date());
    const requestedFrom = this.normalizeDateKeyLoose(options?.from);
    const requestedTo = this.normalizeDateKeyLoose(options?.to);
    const rangeFrom = requestedFrom ?? today;
    const resolvedRangeTo =
      requestedTo
      ?? this.toDateKey(
        this.addDays(
          this.dateFromKey(rangeFrom),
          this.lookaheadDays - 1
        )
      );
    const rangeTo =
      resolvedRangeTo < rangeFrom
        ? rangeFrom
        : resolvedRangeTo;
    const [studios, trainers] = requestedDate
      ? [[], []]
      : await Promise.all([
          this.fetchEntitySummariesSafe('studios', widgetId),
          this.fetchEntitySummariesSafe('trainers', widgetId)
        ]);
    if (!requestedDate) {
      await this.fetchProfile(widgetId);
    }

    const dates = requestedDate
      ? [requestedDate]
      : await this.resolveTournamentDateKeys(
          rangeFrom,
          rangeTo,
          studios.map((studio) => studio.id),
          widgetId
        );
    const includePast = options?.includePast === true;
    const exercises = await Promise.all([
      ...dates.map((dateKey) => this.fetchExercisesByDate(
        dateKey,
        widgetId,
        includePast,
        requestedDate
          ? VIVA_TOURNAMENT_DATE_FAN_IN_STUDIO_IDS_BY_WIDGET[widgetId] ?? []
          : []
      )),
      ...(VIVA_TOURNAMENT_STUDIO_CALENDARS[widgetId] ?? []).map((studioId) =>
        this.fetchStudioCalendar(widgetId, studioId, rangeFrom, rangeTo, includePast, requestedDate)
      )
    ]);

    const studioNames = new Map(studios.map((studio) => [studio.id, studio.name]));
    const trainerNames = new Map(trainers.map((trainer) => [trainer.id, trainer.name]));
    const trainerAvatars = new Map(trainers.map((trainer) => [trainer.id, trainer.avatarUrl]));
    const deduplicated = new Map<string, Tournament>();

    for (const exercise of exercises.flat()) {
      const tournament = this.toTournament(
        exercise,
        studioNames,
        trainerNames,
        trainerAvatars
      );
      if (tournament) {
        deduplicated.set(tournament.id, tournament);
      }
    }

    return this.sortTournaments(Array.from(deduplicated.values()));
  }

  private sortTournaments(tournaments: Tournament[]): Tournament[] {
    return tournaments.sort((left, right) => {
      const leftStartsAt = Date.parse(left.startsAt || '');
      const rightStartsAt = Date.parse(right.startsAt || '');
      const leftRank = Number.isFinite(leftStartsAt) ? leftStartsAt : Number.MAX_SAFE_INTEGER;
      const rightRank = Number.isFinite(rightStartsAt)
        ? rightStartsAt
        : Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) {
        return leftRank - rightRank;
      }
      return String(left.name || '').localeCompare(String(right.name || ''), 'ru');
    });
  }

  private async loadTournamentDetails(id: string, widgetId: string): Promise<Tournament | null> {
    const detailRecord = await this.fetchFirstAvailableRecord([
      `exercises/${encodeURIComponent(id)}`,
      `exercises/${encodeURIComponent(id)}?include=clients,participants,bookings`
    ], widgetId);
    if (!detailRecord) {
      return null;
    }

    const related = await this.fetchRelatedParticipantRecords(id, widgetId);
    const mergedRecord: VivaRawRecord = {
      ...detailRecord,
      clients: [
        ...this.unwrapRecords(detailRecord.clients),
        ...related
      ],
      participants: [
        ...this.unwrapRecords(detailRecord.participants),
        ...related
      ],
      registrations: [
        ...this.unwrapRecords(detailRecord.registrations),
        ...related
      ]
    };
    const tournament = this.toTournament(mergedRecord, new Map(), new Map(), new Map());
    if (!tournament) {
      return null;
    }

    const participants = this.resolveParticipants(mergedRecord);
    return {
      ...tournament,
      participants: participants.length > 0 ? participants : tournament.participants,
      participantsCount:
        participants.length > 0
          ? participants.length
          : tournament.participantsCount
    };
  }

  private async fetchFirstAvailableRecord(
    paths: string[],
    widgetId: string
  ): Promise<VivaRawRecord | null> {
    for (const path of paths) {
      try {
        const payload = await this.fetchJson(path, undefined, widgetId);
        const record = this.unwrapFirstRecord(payload);
        if (record) {
          return record;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private async fetchRelatedParticipantRecords(
    id: string,
    widgetId: string
  ): Promise<VivaRawRecord[]> {
    const paths = [
      `exercises/${encodeURIComponent(id)}/bookings`,
      `exercises/${encodeURIComponent(id)}/clients`,
      `exercises/${encodeURIComponent(id)}/participants`,
      `bookings?exerciseId=${encodeURIComponent(id)}`
    ];
    const [endUserResults, adminRecords] = await Promise.all([
      Promise.allSettled(paths.map((path) => this.fetchJson(path, undefined, widgetId))),
      this.fetchAdminParticipantRecords(id)
    ]);
    return [
      ...endUserResults.flatMap((result) =>
        result.status === 'fulfilled' ? this.unwrapRecords(result.value) : []
      ),
      ...adminRecords
    ];
  }

  private async fetchAdminParticipantRecords(id: string): Promise<VivaRawRecord[]> {
    if (!this.vivaAdminService) {
      return [];
    }

    // The reviewed historical 83 recovery baseline predates the active-booking reader on
    // VivaAdminService. Resolve it structurally so this file stays self-contained for that
    // exact closure; when the reader is absent the legacy display fallback below is used.
    const readActiveBookings = (this.vivaAdminService as unknown as {
      readActiveExerciseBookings?: (exerciseId: string) => Promise<VivaRawRecord[]>;
    }).readActiveExerciseBookings;
    if (typeof readActiveBookings === 'function') {
      try {
        const active = await readActiveBookings.call(this.vivaAdminService, id);
        return active.filter(row => row.isCancelled !== true && row.cancelled !== true
          && row.isCanceled !== true && row.canceled !== true && row.waitlist !== true && row.isWaitlist !== true
          && ![row.status, row.state, row.bookingStatus].some(status =>
            /CANCEL|REFUND|FAIL|EXPIRE|DELETE|REJECT|WAIT(?:ING)?[_ -]?LIST/i.test(String(status ?? ''))))
          .map(row => {
            const clientIds = [this.readNestedId(this.readRecord(row.client)),
              this.readString(row.clientId), this.readString(row.client_id)].filter(Boolean);
            const exerciseIds = [this.readString(row.exerciseId),
              this.readNestedId(this.readRecord(row.exercise))].filter(Boolean);
            const bookingIds = [this.readString(row.id), this.readString(row.bookingId)].filter(Boolean);
            const clientId = clientIds[0], bookingId = bookingIds[0];
            return clientId && bookingId && bookingId !== clientId
              && clientIds.every(value => value === clientId)
              && bookingIds.every(value => value === bookingId)
              && exerciseIds.every(value => value === id)
              ? { ...row, [activeBookingId]: bookingId } : row;
          });
      } catch {
        // Preserve the legacy display fallback, which cannot supply active booking evidence.
      }
    }

    try {
      return await this.vivaAdminService.listExerciseBookings(id);
    } catch (error) {
      this.logger.warn(`Failed to load Viva admin bookings for ${id}: ${String(error)}`);
      return [];
    }
  }

  private async fetchEntitySummaries(path: string, widgetId: string): Promise<VivaEntitySummary[]> {
    const payload = await this.fetchJson(path, undefined, widgetId);
    const summaries: VivaEntitySummary[] = [];

    for (const record of this.unwrapRecords(payload)) {
      const id = this.readString(record.id) ?? this.readString(record.uuid);
      if (!id) {
        continue;
      }

      summaries.push({
        id,
        name:
          this.readString(record.name) ??
          this.readString(record.title) ??
          this.readString(record.fullName) ??
          this.readString(record.full_name) ??
          this.readString(record.displayName) ??
          this.readString(record.display_name),
        avatarUrl: this.readAvatarUrl(record) ?? null
      });
    }

    return summaries;
  }

  private async fetchEntitySummariesSafe(
    path: string,
    widgetId: string
  ): Promise<VivaEntitySummary[]> {
    try {
      const cacheType = this.resolveReferenceCacheType(path);
      if (cacheType && this.vivaReferenceCache) {
        return await this.vivaReferenceCache.getOrLoad({
          widgetId,
          type: cacheType,
          load: () => this.fetchEntitySummaries(path, widgetId)
        });
      }
      return await this.fetchEntitySummaries(path, widgetId);
    } catch (error) {
      this.logger.warn(`Failed to load Viva ${path}: ${String(error)}`);
      return [];
    }
  }

  private async fetchProfile(widgetId: string): Promise<void> {
    if (!this.profilePreloadEnabled) {
      return;
    }

    try {
      if (this.vivaReferenceCache) {
        await this.vivaReferenceCache.getOrLoad({
          widgetId,
          type: 'profile',
          load: () => this.fetchJson('profile', undefined, widgetId)
        });
        return;
      }
      await this.fetchJson('profile', undefined, widgetId);
    } catch (error) {
      this.logger.warn(`Failed to preload Viva schedule profile: ${String(error)}`);
    }
  }

  private async fetchExercisesByDate(
    dateKey: string,
    widgetId: string,
    includePast = false,
    supplementalStudioIds: readonly string[] = []
  ): Promise<VivaRawRecord[]> {
    const query = {
      date: dateKey,
      ...(includePast ? { includePast: 'true', past: 'true' } : {})
    };
    const payloads = await Promise.all([
      this.fetchJson('exercises', query, widgetId),
      ...supplementalStudioIds.map((studioId) => this.fetchJson(
        'exercises',
        { ...query, studioId },
        widgetId
      ))
    ]);

    return payloads.flatMap((payload) => this.unwrapRecords(payload));
  }

  private async fetchStudioCalendar(
    widgetId: string,
    studioId: string,
    from: string,
    to: string,
    includePast: boolean,
    requestedDate?: string
  ): Promise<VivaRawRecord[]> {
    try {
      // Manual refresh already supplies a day. For background refresh, only read
      // dates advertised by this club, with at most two concurrent reads per club.
      const dates = requestedDate ? [requestedDate] :
        (await this.fetchTournamentDatesByQuery(from, to, studioId, true, widgetId))
          .filter((date) => date >= from && date <= to);
      const rows: VivaRawRecord[] = [];
      for (let i = 0; i < dates.length; i += 2) {
        const batch = await Promise.all(dates.slice(i, i + 2).map(async (date) => {
          const payload = await this.fetchJson('exercises', {
            date, studioId, ...(includePast ? { includePast: 'true', past: 'true' } : {})
          }, widgetId);
          if (!Array.isArray(payload) || payload.some((row) =>
            !this.isRecord(row) || this.readStudioId(row) !== studioId
          )) {
            throw new Error('Invalid studio day response');
          }
          return payload as VivaRawRecord[];
        }));
        rows.push(...batch.flat());
      }
      return rows;
    } catch (error) {
      throw new Error(`Failed Viva studio calendar ${studioId}: ${String(error)}`);
    }
  }

  private async fetchTournamentDates(
    dateFrom: string,
    dateTo: string,
    studioIds: string[],
    widgetId: string
  ): Promise<string[]> {
    const withExerciseTypeIdsByStudio = await this.fetchTournamentDatesByQuery(
      dateFrom,
      dateTo,
      studioIds,
      true,
      widgetId
    );
    const withExerciseTypeIdsAllStudios =
      studioIds.length > 0
        ? await this.fetchTournamentDatesByQuery(dateFrom, dateTo, [], true, widgetId)
        : [];
    const withExerciseTypeIds = Array.from(
      new Set([...withExerciseTypeIdsByStudio, ...withExerciseTypeIdsAllStudios])
    );
    if (withExerciseTypeIds.length > 0 || this.exerciseTypeIds.length === 0) {
      return withExerciseTypeIds;
    }

    this.logger.warn(
      'Viva tournament dates returned empty with configured exerciseTypeIds; retrying without exerciseTypeIds filter'
    );
    const withoutExerciseTypeIdsByStudio = await this.fetchTournamentDatesByQuery(
      dateFrom,
      dateTo,
      studioIds,
      false,
      widgetId
    );
    const withoutExerciseTypeIdsAllStudios =
      studioIds.length > 0
        ? await this.fetchTournamentDatesByQuery(dateFrom, dateTo, [], false, widgetId)
        : [];

    return Array.from(
      new Set([...withoutExerciseTypeIdsByStudio, ...withoutExerciseTypeIdsAllStudios])
    );
  }

  private async fetchTournamentDatesByQuery(
    dateFrom: string,
    dateTo: string,
    studioIds: string[] | string,
    includeExerciseTypeIds: boolean,
    widgetId: string
  ): Promise<string[]> {
    const query = new URLSearchParams();
    query.set('dateFrom', dateFrom);
    query.set('dateTo', dateTo);
    if (typeof studioIds === 'string') {
      query.set('studioId', studioIds);
    } else {
      studioIds.forEach((studioId) => query.append('studioIds', studioId));
    }
    if (includeExerciseTypeIds) {
      // Discover closed and corporate dates too; filter individual exercises below.
      new Set([...this.exerciseTypeIds, CLOSED_EXERCISE_TYPE_ID, CORPORATE_EXERCISE_TYPE_ID])
        .forEach((typeId) => query.append('exerciseTypeIds', typeId));
    }

    const payload = await this.fetchJson(`exercises/dates?${query.toString()}`, undefined, widgetId);
    if (typeof studioIds === 'string') {
      const dates = Array.isArray(payload) ? payload : this.readRecord(payload)?.availableDates;
      if (!Array.isArray(dates) || dates.some((date) => typeof date !== 'string' || !this.normalizeDateKey(date))) {
        throw new Error('Invalid studio calendar dates');
      }
      return this.collectDateKeys(dates);
    }
    return this.collectDateKeys(payload);
  }

  private async resolveTournamentDateKeys(
    today: string,
    dateTo: string,
    studioIds: string[],
    widgetId: string
  ): Promise<string[]> {
    const tournamentDates = await this.fetchTournamentDates(today, dateTo, studioIds, widgetId);

    return Array.from(
      new Set(
        [today, ...tournamentDates].filter(
          (dateKey) => dateKey >= today && dateKey <= dateTo
        )
      )
    ).sort();
  }

  private async fetchJson(
    path: string,
    query?: Record<string, string>,
    widgetId?: string
  ): Promise<unknown> {
    const url = this.buildUrl(path, query, widgetId);
    const resolvedWidgetId = widgetId ?? this.widgetIds[0] ?? 'default';
    const priority = this.resolveRequestPriority(path);
    const execute = async (signal?: AbortSignal): Promise<unknown> => {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': this.endUserUserAgent
        },
        signal: signal ?? this.buildAbortSignal()
      });

      if (!response.ok) {
        throw this.buildVivaRequestError(path, response);
      }

      return response.json();
    };
    if (this.governorEnabled && this.vivaRequestGovernor) {
      return this.vivaRequestGovernor.run({
        key: `GET ${url}`,
        bucket: `viva:${resolvedWidgetId}:${priority}`,
        priority,
        timeoutMs: this.requestTimeoutMs,
        execute
      });
    }

    return execute();
  }

  private buildVivaRequestError(path: string, response: Response): Error {
    const error = new Error(`Viva request ${path} failed with status ${response.status}`) as Error & {
      status?: number;
      retryAfterMs?: number;
    };
    error.status = response.status;
    const retryAfterMs = this.parseRetryAfterMs(response.headers.get('retry-after'));
    if (retryAfterMs !== undefined) {
      error.retryAfterMs = retryAfterMs;
    }
    return error;
  }

  private parseRetryAfterMs(value: string | null): number | undefined {
    const normalized = this.normalizeString(value ?? undefined);
    if (!normalized) {
      return undefined;
    }
    const seconds = Number(normalized);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.floor(seconds * 1000);
    }
    const dateMs = Date.parse(normalized);
    if (!Number.isFinite(dateMs)) {
      return undefined;
    }
    const diff = dateMs - Date.now();
    return diff > 0 ? diff : undefined;
  }

  private resolveRequestPriority(path: string): 'catalog' | 'detail' | 'reference' {
    const normalized = String(path || '').replace(/^\/+/, '').toLowerCase();
    if (
      normalized === 'studios'
      || normalized === 'trainers'
      || normalized === 'profile'
      || normalized.startsWith('exercise-types')
      || normalized.startsWith('types')
    ) {
      return 'reference';
    }
    if (normalized.includes('/bookings') || normalized.includes('/clients')) {
      return 'detail';
    }
    return 'catalog';
  }

  private resolveReferenceCacheType(path: string): VivaReferenceCacheType | undefined {
    const normalized = String(path || '').replace(/^\/+/, '').toLowerCase();
    if (normalized === 'studios') {
      return 'studios';
    }
    if (normalized === 'trainers') {
      return 'trainers';
    }
    if (normalized === 'rooms') {
      return 'rooms';
    }
    if (normalized === 'exercise-types' || normalized === 'types') {
      return 'exerciseTypes';
    }
    if (normalized === 'profile') {
      return 'profile';
    }
    return undefined;
  }

  private buildUrl(path: string, query?: Record<string, string>, widgetId?: string): string {
    const resolvedWidgetId = widgetId ?? this.widgetIds[0];
    if (!resolvedWidgetId) {
      throw new Error('Viva widget id is not configured');
    }
    const cleanPath = String(path || '').replace(/^\/+/, '');
    const url = new URL(
      `/end-user/api/v1/${encodeURIComponent(resolvedWidgetId)}/${cleanPath}`,
      `${this.apiBaseUrl}/`
    );
    Object.entries(query || {}).forEach(([key, value]) => {
      url.searchParams.set(key, value);
    });
    return url.toString();
  }

  private readStudioId(exercise: VivaRawRecord): string | undefined {
    return this.readString(exercise.studioId) ??
      this.readString(exercise.studio_id) ??
      this.readNestedId(exercise.studio) ??
      this.readString(exercise.clubId) ??
      this.readString(exercise.club_id);
  }

  // The Home mirror reads only the anonymous public calendars. Never attach
  // a viewer or administrator credential, or switch to an admin catalogue on error.
  async homeScheduleExercises(date: string, signal: AbortSignal, region: 'default' | 'spb' | 'Lyubertsy' | 'Zavidovo'): Promise<unknown> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('VIVA_SCHEDULE_QUERY');
    const url = new URL('https://api.vivacrm.ru/end-user/api/v1/iSkq6G/exercises');
    url.searchParams.set('date', date);
    if (region === 'spb') url.searchParams.set('city', 'Санкт-Петербург');
    if (region === 'Lyubertsy' || region === 'Zavidovo')
      url.searchParams.set('studioId', HOME_STUDIOS[region]);
    const response = await fetch(url, { method: 'GET', signal, redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': 'PadlHub/1.0' }
    });
    if (response.ok && (response.status !== 200 || response.headers.has('content-range'))) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('SCHEDULE_INCOMPLETE');
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json') || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw this.buildVivaRequestError('home-schedule', response);
      throw new Error('SCHEDULE_PAYLOAD');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > 8 * 1024 * 1024) throw Error('SCHEDULE_SIZE');
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (region === 'Lyubertsy' || region === 'Zavidovo') {
      if (!Array.isArray(payload) || payload.some(row => row?.studio?.id !== HOME_STUDIOS[region]))
        throw new Error('SCHEDULE_STUDIO');
    }
    return payload;
  }

  // Reuse the public tournament mapper for an already fetched Home calendar.
  // Never perform participant/detail I/O for this projection.
  homeTournament(row: Record<string, unknown>): Tournament | null {
    return this.toTournament(row, new Map(), new Map(), new Map());
  }

  private toTournament(
    exercise: VivaRawRecord,
    studioNames: Map<string, string | undefined>,
    trainerNames: Map<string, string | undefined>,
    trainerAvatars: Map<string, string | null | undefined>
  ): Tournament | null {
    const direction = this.readRecord(exercise.direction);
    const type = this.readRecord(exercise.type);
    const studio = this.readRecord(exercise.studio);
    const name =
      this.readString(exercise.name) ??
      this.readString(exercise.title) ??
      this.readString(exercise.exerciseName) ??
      this.readString(exercise.exercise_name) ??
      this.readString(exercise.serviceName) ??
      this.readString(exercise.service_name) ??
      this.readDisplayName(direction) ??
      this.readDisplayName(type);
    const exerciseType = this.resolveExerciseType(exercise);
    const isClosedCorporateTournament =
      exerciseType.id === CLOSED_EXERCISE_TYPE_ID
      && this.readString(direction?.id) === CORPORATE_TOURNAMENT_DIRECTION_ID;
    const corporateDirectionName = (this.readDisplayName(direction) ?? '')
      .trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    const isCorporateTournament =
      exerciseType.id === CORPORATE_EXERCISE_TYPE_ID
      && CORPORATE_TOURNAMENT_DIRECTION_NAMES.has(corporateDirectionName);
    if (!isClosedCorporateTournament && !isCorporateTournament && !this.isTournamentExercise(name, exerciseType)) {
      return null;
    }

    const startsAt =
      this.readDateTimeString(exercise.startsAt) ??
      this.readDateTimeString(exercise.starts_at) ??
      this.readDateTimeString(exercise.startAt) ??
      this.readDateTimeString(exercise.start_at) ??
      this.readDateTimeString(exercise.startDateTime) ??
      this.readDateTimeString(exercise.start_date_time) ??
      this.readDateTimeString(exercise.timeFrom) ??
      this.readDateTimeString(exercise.time_from) ??
      this.readDateTimeString(exercise.timeStart) ??
      this.readDateTimeString(exercise.time_start) ??
      this.composeDateTime(
        this.readDateString(exercise.date) ??
          this.readDateString(exercise.startDate) ??
          this.readDateString(exercise.start_date),
        this.readTimeString(exercise.timeFrom) ??
          this.readTimeString(exercise.time_from) ??
          this.readTimeString(exercise.startTime) ??
          this.readTimeString(exercise.start_time)
      );
    const endsAt =
      this.readDateTimeString(exercise.endsAt) ??
      this.readDateTimeString(exercise.ends_at) ??
      this.readDateTimeString(exercise.endAt) ??
      this.readDateTimeString(exercise.end_at) ??
      this.readDateTimeString(exercise.endDateTime) ??
      this.readDateTimeString(exercise.end_date_time) ??
      this.readDateTimeString(exercise.timeTo) ??
      this.readDateTimeString(exercise.time_to) ??
      this.readDateTimeString(exercise.timeEnd) ??
      this.readDateTimeString(exercise.time_end) ??
      this.composeDateTime(
        this.readDateString(exercise.date) ??
          this.readDateString(exercise.endDate) ??
          this.readDateString(exercise.end_date),
        this.readTimeString(exercise.timeTo) ??
          this.readTimeString(exercise.time_to) ??
          this.readTimeString(exercise.endTime) ??
          this.readTimeString(exercise.end_time)
      );
    const studioId = this.readStudioId(exercise);
    const trainerId =
      this.readString(exercise.trainerId) ??
      this.readString(exercise.trainer_id) ??
      this.readString(exercise.coachId) ??
      this.readString(exercise.coach_id) ??
      this.readNestedId(exercise.trainer) ??
      this.readNestedId(exercise.coach) ??
      this.readNestedFirstId(exercise.trainers);
    const explicitExerciseId =
      this.readString(exercise.exerciseId) ??
      this.readString(exercise.exercise_id) ??
      this.readString(exercise.eventId) ??
      this.readString(exercise.event_id);
    const id =
      this.readString(exercise.id) ??
      this.readString(exercise.uuid) ??
      explicitExerciseId ??
      this.buildSyntheticTournamentId(name, startsAt, studioId, trainerId, exerciseType.id);
    const exerciseId =
      explicitExerciseId ??
      this.readString(exercise.uuid) ??
      (this.looksLikeUuid(id) ? id : undefined);
    const rawStatus =
      this.readString(exercise.status) ??
      this.readString(exercise.state) ??
      this.readString(exercise.bookingStatus) ??
      this.readString(exercise.booking_status);
    const canceledFlag = this.resolveCanceledFlag(exercise);
    const tournamentType = this.resolveTournamentType(name, exerciseType);
    const maxPlayers = this.resolveMaxPlayers(exercise);
    const participants = this.resolveParticipants(exercise);
    const participantsCount = this.resolveParticipantsCount(exercise);
    const studioName =
      (studioId ? studioNames.get(studioId) : undefined) ??
      this.readDisplayName(studio);
    const courtName =
      this.readString(exercise.courtName) ??
      this.readString(exercise.court_name) ??
      this.readString(exercise.roomName) ??
      this.readString(exercise.room_name) ??
      this.readDisplayName(exercise.court) ??
      this.readDisplayName(exercise.room);
    const locationName = [studioName, courtName].filter(Boolean).join(' · ') || undefined;
    const trainerName =
      (trainerId ? trainerNames.get(trainerId) : undefined) ??
      this.readDisplayName(this.readFirstRecord(exercise.trainers)) ??
      this.readDisplayName(exercise.trainer) ??
      this.readDisplayName(exercise.coach);
    const trainerAvatarUrl =
      (trainerId ? trainerAvatars.get(trainerId) : undefined) ??
      this.readAvatarUrl(this.readFirstRecord(exercise.trainers)) ??
      this.readAvatarUrl(exercise.trainer) ??
      this.readAvatarUrl(exercise.coach) ??
      undefined;

    return {
      id,
      source: 'VIVA',
      exerciseId,
      ...(isClosedCorporateTournament || isCorporateTournament ? { isPublic: false } : {}),
      name:
        name ||
        [exerciseType.name, studioId ? studioNames.get(studioId) : undefined]
          .filter(Boolean)
          .join(' · ') ||
        `Турнир ${startsAt || id}`,
      status: this.normalizeTournamentStatus(rawStatus, startsAt, endsAt, canceledFlag),
      rawStatus: rawStatus ?? undefined,
      gameId:
        this.readString(exercise.gameId) ??
        this.readString(exercise.game_id) ??
        this.readString(direction?.id) ??
        exerciseType.id,
      studioId: studioId ?? undefined,
      studioName: studioName ?? undefined,
      courtName: courtName ?? undefined,
      locationName,
      trainerId: trainerId ?? undefined,
      trainerName: trainerName ?? undefined,
      trainerAvatarUrl,
      exerciseTypeId: exerciseType.id,
      tournamentType: tournamentType ?? undefined,
      maxPlayers: maxPlayers ?? undefined,
      participants: participants.length > 0 ? participants : undefined,
      participantsCount:
        participantsCount !== undefined
          ? participantsCount
          : participants.length > 0
            ? participants.length
            : undefined,
      startsAt: startsAt ?? undefined,
      endsAt: endsAt ?? undefined,
      createdAt:
        this.readDateTimeString(exercise.createdAt) ??
        this.readDateTimeString(exercise.created_at),
      updatedAt:
        this.readDateTimeString(exercise.updatedAt) ??
        this.readDateTimeString(exercise.updated_at)
    };
  }

  private resolveExerciseType(exercise: VivaRawRecord): VivaExerciseTypeResolution {
    const directTypeId =
      this.readString(exercise.exerciseTypeId) ??
      this.readString(exercise.exercise_type_id) ??
      this.readString(exercise.typeId) ??
      this.readString(exercise.type_id) ??
      this.readString(exercise.serviceId) ??
      this.readString(exercise.service_id);
    const directTypeName =
      this.readString(exercise.exerciseTypeName) ??
      this.readString(exercise.exercise_type_name) ??
      this.readString(exercise.typeName) ??
      this.readString(exercise.type_name);

    const nestedSource =
      this.readRecord(exercise.exerciseType) ??
      this.readRecord(exercise.exercise_type) ??
      this.readRecord(exercise.type) ??
      this.readRecord(exercise.service);

    return {
      id:
        directTypeId ??
        (nestedSource
          ? this.readString(nestedSource.id) ??
            this.readString(nestedSource.typeId) ??
            this.readString(nestedSource.type_id)
          : undefined),
      name:
        directTypeName ??
        (nestedSource
          ? this.readString(nestedSource.name) ??
            this.readString(nestedSource.title) ??
            this.readString(nestedSource.typeName) ??
            this.readString(nestedSource.type_name)
          : undefined)
    };
  }

  private isTournamentExercise(
    exerciseName: string | undefined,
    exerciseType: VivaExerciseTypeResolution
  ): boolean {
    const looksLikeTournament = /турнир|лига|tournament|cup/i.test(
      [exerciseName, exerciseType.name].filter(Boolean).join(' ')
    );
    if (exerciseType.id && this.exerciseTypeIds.includes(exerciseType.id)) {
      return true;
    }

    if (looksLikeTournament) {
      return true;
    }

    if (exerciseType.id && this.exerciseTypeIds.length > 0) {
      return false;
    }

    return looksLikeTournament;
  }

  private resolveTournamentType(
    exerciseName: string | undefined,
    exerciseType: VivaExerciseTypeResolution
  ): string | undefined {
    const haystack = [exerciseName, exerciseType.name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    if (!haystack) {
      return undefined;
    }
    if (/американо|americano/.test(haystack)) {
      return 'Американо';
    }
    if (/мексикано|mexicano/.test(haystack)) {
      return 'Мексикано';
    }
    if (/лига|league/.test(haystack)) {
      return 'Лига';
    }
    if (/кубок|cup/.test(haystack)) {
      return 'Кубок';
    }
    if (/турнир|tournament/.test(haystack)) {
      return 'Турнир';
    }
    if (/сетк|grid|playoff|knockout/.test(haystack)) {
      return 'Сетка';
    }
    return undefined;
  }

  private resolveMaxPlayers(exercise: VivaRawRecord): number | undefined {
    const keys = [
      'maxPlayers',
      'max_players',
      'maxClientsCount',
      'max_clients_count',
      'maxClients',
      'max_clients',
      'playersMax',
      'players_max',
      'maxParticipants',
      'max_participants',
      'participantsLimit',
      'participants_limit',
      'participantLimit',
      'participant_limit',
      'visitorsLimit',
      'visitors_limit',
      'maxVisitors',
      'max_visitors',
      'capacity',
      'placeCount',
      'place_count',
      'placesCount',
      'places_count',
      'countPlaces',
      'count_places',
      'slotsLimit',
      'slots_limit',
      'slotsCount',
      'slots_count',
      'clientsLimit',
      'clients_limit',
      'peopleLimit',
      'people_limit'
    ];
    const sources = [
      exercise,
      this.readRecord(exercise.booking),
      this.readRecord(exercise.settings),
      this.readRecord(exercise.metadata),
      this.readRecord(exercise.exerciseType),
      this.readRecord(exercise.exercise_type),
      this.readRecord(exercise.type),
      this.readRecord(exercise.service)
    ];

    for (const source of sources) {
      if (!source) {
        continue;
      }
      for (const key of keys) {
        const value = this.readPositiveInteger(source[key]);
        if (value) {
          return value;
        }
      }
    }

    return undefined;
  }

  private resolveParticipantsCount(exercise: VivaRawRecord): number | undefined {
    const keys = ['clientsCount', 'clients_count', 'participantsCount', 'participants_count'];
    const sources = [
      exercise,
      this.readRecord(exercise.booking),
      this.readRecord(exercise.settings),
      this.readRecord(exercise.metadata)
    ];

    for (const source of sources) {
      if (!source) {
        continue;
      }
      for (const key of keys) {
        const value = this.readNonNegativeInteger(source[key]);
        if (value !== undefined) {
          return value;
        }
      }
    }

    return undefined;
  }

  private resolveParticipants(exercise: VivaRawRecord): MediaRecoveryParticipant[] {
    const participants = new Map<string, MediaRecoveryParticipant>();
    const sources = [
      exercise,
      this.readRecord(exercise.booking),
      this.readRecord(exercise.settings),
      this.readRecord(exercise.metadata)
    ];
    const keys = [
      'clients',
      'clientList',
      'client_list',
      'participants',
      'participantList',
      'participant_list',
      'players',
      'playerList',
      'player_list',
      'members',
      'memberList',
      'member_list',
      'visitors',
      'visitorList',
      'visitor_list',
      'guests',
      'guestList',
      'guest_list',
      'bookings',
      'bookingList',
      'booking_list',
      'registrations',
      'registrationList',
      'registration_list'
    ];

    sources.forEach((source) => {
      if (!source) {
        return;
      }
      keys.forEach((key) => {
        this.collectParticipantsFromValue(source[key], participants);
      });
    });

    return [...participants.values()];
  }

  private collectParticipantsFromValue(
    value: unknown,
    participants: Map<string, MediaRecoveryParticipant>
  ): void {
    if (Array.isArray(value)) {
      value.forEach((entry) => this.pushParticipant(entry, participants));
      return;
    }

    const record = this.readRecord(value);
    if (!record) {
      return;
    }

    const nestedArrays = [
      'data',
      'items',
      'results',
      'content',
      'records',
      'list',
      'bookings',
      'clients',
      'clientList',
      'customers',
      'customerList',
      'participants',
      'players',
      'members',
      'visitors',
      'guests',
      'registrations'
    ];
    for (const key of nestedArrays) {
      if (Array.isArray(record[key])) {
        this.collectParticipantsFromValue(record[key], participants);
      }
    }

    this.pushParticipant(record, participants);
  }

  private pushParticipant(
    value: unknown,
    participants: Map<string, MediaRecoveryParticipant>
  ): void {
    const participant = this.toParticipant(value);
    if (!participant) {
      return;
    }

    const key = this.buildParticipantKey(participant);
    const previous = participants.get(key);
    if (!previous) {
      participants.set(key, participant);
    } else if (participant.vivaBookingId && participant.id && participant.id === previous.id && !previous.vivaBookingId) {
      previous.vivaBookingId = participant.vivaBookingId;
      previous.paymentStatus = participant.paymentStatus;
    }
  }

  private toParticipant(value: unknown): MediaRecoveryParticipant | null {
    const record = this.readRecord(value);
    if (!record) {
      return null;
    }

    const subject = this.resolveParticipantSubject(record);
    const name =
      this.readDisplayName(subject) ??
      this.readString(record.clientName) ??
      this.readString(record.client_name) ??
      this.readDisplayName(record);
    if (!name) {
      return null;
    }

    const vivaBookingId = record[activeBookingId];
    const settlement = this.readRecord(record.bookingSettlement);
    const paid = vivaBookingId && record.settled === true && settlement?.status === 'PAID'
      && settlement.outstanding === 0;
    const paymentStatus = paid ? 'PAID' : this.resolveParticipantPaymentStatus(record);
    return {
      ...(vivaBookingId ? { vivaBookingId } : {}),
      id:
        this.readString(record.clientId) ??
        this.readString(record.client_id) ??
        this.readNestedId(subject) ??
        this.readString(record.id) ??
        undefined,
      name,
      phone:
        this.readPhone(subject?.phone) ??
        this.readPhone(subject?.phoneNumber) ??
        this.readPhone(subject?.phone_number) ??
        this.readPhone(subject?.mobilePhone) ??
        this.readPhone(subject?.mobile_phone) ??
        this.readPhone(record.phone) ??
        this.readPhone(record.phoneNumber) ??
        this.readPhone(record.phone_number) ??
        this.readPhone(record.mobilePhone) ??
        this.readPhone(record.mobile_phone) ??
        this.readPhone(record.clientPhone) ??
        this.readPhone(record.client_phone) ??
        undefined,
      avatarUrl:
        this.readAvatarUrl(subject) ??
        this.readAvatarUrl(record) ??
        undefined,
      paymentStatus: paymentStatus ?? undefined,
      status: 'REGISTERED'
    };
  }

  private resolveParticipantSubject(record: VivaRawRecord): VivaRawRecord | null {
    return (
      this.readRecord(record.client) ??
      this.readRecord(record.customer) ??
      this.readRecord(record.user) ??
      this.readRecord(record.person) ??
      this.readRecord(record.member) ??
      this.readRecord(record.player) ??
      this.readRecord(record.visitor) ??
      this.readRecord(record.guest) ??
      this.readRecord(record.participant) ??
      this.readRecord(record.bookingClient) ??
      this.readRecord(record.booking_client)
    );
  }

  private resolveParticipantPaymentStatus(
    record: VivaRawRecord
  ): TournamentPaymentStatus | undefined {
    const paidFlags = [
      record.isPaid,
      record.paid,
      record.paymentReceived,
      record.payment_received
    ];
    if (paidFlags.some((flag) => flag === true)) {
      return 'PAID';
    }

    const rawStatus =
      this.readString(record.paymentStatus) ??
      this.readString(record.payment_status) ??
      this.readString(record.paymentState) ??
      this.readString(record.payment_state);
    const normalized = this.normalizeStatus(rawStatus);
    if (!normalized) {
      return undefined;
    }
    if (['PAID', 'PAYED', 'SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(normalized)) {
      return 'PAID';
    }
    if (['UNPAID', 'PENDING', 'NEW', 'CREATED', 'WAITING'].includes(normalized)) {
      return 'UNPAID';
    }
    return undefined;
  }

  private buildParticipantKey(participant: TournamentParticipant): string {
    const phone = this.readPhone(participant.phone);
    if (phone) {
      return `phone:${phone}`;
    }
    return `name:${String(participant.name || '').trim().toLowerCase()}`;
  }

  private normalizeTournamentStatus(
    rawStatus?: string,
    startsAt?: string,
    endsAt?: string,
    canceledFlag?: boolean
  ): TournamentStatus {
    if (canceledFlag === true) {
      return TournamentStatus.CANCELED;
    }
    const normalized = this.normalizeStatus(rawStatus);
    if (['CANCELED', 'CANCELLED', 'DELETED'].includes(normalized)) {
      return TournamentStatus.CANCELED;
    }
    if (
      [
        'REGISTRATION',
        'ENROLLMENT',
        'OPEN_REGISTRATION',
        'REG_OPEN',
        'AVAILABLE',
        'OPEN'
      ].includes(normalized)
    ) {
      return TournamentStatus.REGISTRATION;
    }
    if (['RUNNING', 'ACTIVE', 'IN_PROGRESS'].includes(normalized)) {
      return TournamentStatus.RUNNING;
    }
    if (['FINISHED', 'COMPLETED', 'DONE', 'CLOSED'].includes(normalized)) {
      return TournamentStatus.FINISHED;
    }
    if (['PLANNED', 'DRAFT', 'SCHEDULED', 'NEW'].includes(normalized)) {
      return TournamentStatus.PLANNED;
    }

    const now = Date.now();
    const startsAtMs = Date.parse(startsAt || '');
    const endsAtMs = Date.parse(endsAt || '');
    if (Number.isFinite(startsAtMs) && startsAtMs > now) {
      return TournamentStatus.REGISTRATION;
    }
    if (
      Number.isFinite(startsAtMs) &&
      startsAtMs <= now &&
      (!Number.isFinite(endsAtMs) || endsAtMs >= now)
    ) {
      return TournamentStatus.RUNNING;
    }
    if (Number.isFinite(endsAtMs) && endsAtMs < now) {
      return TournamentStatus.FINISHED;
    }

    return TournamentStatus.UNKNOWN;
  }

  private resolveCanceledFlag(exercise: VivaRawRecord): boolean {
    const sources = [
      exercise,
      this.readRecord(exercise.booking),
      this.readRecord(exercise.settings),
      this.readRecord(exercise.metadata)
    ].filter((source): source is VivaRawRecord => Boolean(source));
    const keys = [
      'canceled',
      'cancelled',
      'isCanceled',
      'isCancelled',
      'deleted',
      'isDeleted',
      'cancelledFlag',
      'canceledFlag'
    ];

    let hasExplicitFalse = false;
    for (const source of sources) {
      for (const key of keys) {
        const parsed = this.readBooleanFlag(source[key]);
        if (parsed === true) {
          return true;
        }
        if (parsed === false) {
          hasExplicitFalse = true;
        }
      }
    }

    if (hasExplicitFalse) {
      return false;
    }

    return sources.some((source) =>
      [
        source.canceledAt,
        source.cancelledAt,
        source.cancellationDate,
        source.cancellationTime
      ].some((value) => Boolean(this.readString(value)))
    );
  }

  private unwrapRecords(payload: unknown): VivaRawRecord[] {
    if (Array.isArray(payload)) {
      return payload.filter(this.isRecord);
    }

    const record = this.readRecord(payload);
    if (!record) {
      return [];
    }

    const keys = [
      'data',
      'result',
      'items',
      'results',
      'content',
      'records',
      'list',
      'bookings',
      'clients',
      'participants',
      'players',
      'members',
      'visitors',
      'guests',
      'registrations',
      'studios',
      'trainers',
      'exercises',
      'dates'
    ];

    for (const key of keys) {
      const value = record[key];
      if (Array.isArray(value)) {
        return value.filter(this.isRecord);
      }
      const nested = this.readRecord(value);
      if (nested) {
        const nestedRecords = this.unwrapRecords(nested);
        if (nestedRecords.length > 0) {
          return nestedRecords;
        }
      }
    }

    return [];
  }

  private unwrapFirstRecord(payload: unknown): VivaRawRecord | null {
    const direct = this.readRecord(payload);
    if (direct) {
      for (const key of ['data', 'item', 'result', 'exercise']) {
        const nested = this.readRecord(direct[key]);
        if (nested) {
          return nested;
        }
      }
      return direct;
    }

    const records = this.unwrapRecords(payload);
    return records[0] ?? null;
  }

  private collectDateKeys(payload: unknown): string[] {
    const collected = new Set<string>();
    const walk = (value: unknown): void => {
      if (typeof value === 'string') {
        const dateKey = this.readDateString(value);
        if (dateKey) {
          collected.add(dateKey);
        }
        return;
      }

      if (Array.isArray(value)) {
        value.forEach((item) => walk(item));
        return;
      }

      const record = this.readRecord(value);
      if (!record) {
        return;
      }

      Object.values(record).forEach((item) => walk(item));
    };

    walk(payload);
    return Array.from(collected).sort();
  }

  private buildSyntheticTournamentId(
    name?: string,
    startsAt?: string,
    studioId?: string,
    trainerId?: string,
    exerciseTypeId?: string
  ): string {
    return [
      'viva-tournament',
      name || 'unknown',
      startsAt || 'no-start',
      studioId || 'no-studio',
      trainerId || 'no-trainer',
      exerciseTypeId || 'no-type'
    ]
      .join('-')
      .replace(/[^a-zA-Z0-9а-яА-Я_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private readNestedId(value: unknown): string | undefined {
    const record = this.readRecord(value);
    if (!record) {
      return undefined;
    }

    return (
      this.readString(record.id) ??
      this.readString(record.uuid) ??
      this.readString(record.trainerId) ??
      this.readString(record.trainer_id) ??
      this.readString(record.studioId) ??
      this.readString(record.studio_id)
    );
  }

  private readNestedFirstId(value: unknown): string | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }

    for (const item of value) {
      const id = this.readNestedId(item);
      if (id) {
        return id;
      }
    }

    return undefined;
  }

  private readFirstRecord(value: unknown): VivaRawRecord | null {
    if (!Array.isArray(value)) {
      return null;
    }

    for (const item of value) {
      const record = this.readRecord(item);
      if (record) {
        return record;
      }
    }

    return null;
  }

  private readDisplayName(value: unknown): string | undefined {
    const record = this.readRecord(value);
    if (!record) {
      return undefined;
    }

    const directName =
      this.readString(record.name) ??
      this.readString(record.title) ??
      this.readString(record.fullName) ??
      this.readString(record.full_name) ??
      this.readString(record.displayName) ??
      this.readString(record.display_name);
    if (directName) {
      return directName;
    }

    const firstName = this.readString(record.firstName) ?? this.readString(record.first_name);
    const lastName = this.readString(record.lastName) ?? this.readString(record.last_name);
    return [firstName, lastName].filter(Boolean).join(' ') || undefined;
  }

  private readAvatarUrl(value: unknown): string | undefined {
    const record = this.readRecord(value);
    if (!record) {
      return undefined;
    }

    return (
      this.readString(record.photo) ??
      this.readString(record.avatar) ??
      this.readString(record.avatarUrl) ??
      this.readString(record.avatar_url) ??
      this.readString(record.imageUrl) ??
      this.readString(record.image_url) ??
      this.readString(record.photoUrl) ??
      this.readString(record.photo_url)
    );
  }

  private readDateTimeString(value: unknown): string | undefined {
    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) {
      return normalized;
    }

    return undefined;
  }

  private readDateString(value: unknown): string | undefined {
    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const match = normalized.match(/(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : undefined;
  }

  private readTimeString(value: unknown): string | undefined {
    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const match = normalized.match(/^(\d{1,2}:\d{2})(?::\d{2})?$/);
    if (!match) {
      return undefined;
    }

    const [hoursRaw, minutesRaw] = match[1].split(':');
    const hours = Number(hoursRaw);
    const minutes = Number(minutesRaw);
    if (!Number.isFinite(hours) || hours < 0 || hours > 23) {
      return undefined;
    }
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 59) {
      return undefined;
    }

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  }

  private composeDateTime(dateKey?: string, timeValue?: string): string | undefined {
    if (!dateKey || !timeValue) {
      return undefined;
    }

    return `${dateKey}T${timeValue}:00`;
  }

  private normalizeStatus(value?: string): string {
    return String(value || '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
  }

  private readBooleanFlag(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value === 1) {
        return true;
      }
      if (value === 0) {
        return false;
      }
      return undefined;
    }

    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }
    const lower = normalized.toLowerCase();
    if (['true', '1', 'yes', 'y', 'on', 'да'].includes(lower)) {
      return true;
    }
    if (['false', '0', 'no', 'n', 'off', 'нет'].includes(lower)) {
      return false;
    }
    return undefined;
  }

  private readString(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(Math.trunc(value));
    }
    if (typeof value !== 'string') {
      return undefined;
    }

    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private readPositiveInteger(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.trunc(value);
    }

    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const parsed = Number(normalized);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }

    const digits = normalized.replace(/\D+/g, '');
    if (!digits) {
      return undefined;
    }

    const numeric = Number(digits);
    return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : undefined;
  }

  private readNonNegativeInteger(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value);
    }

    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const parsed = Number(normalized);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.trunc(parsed);
    }

    const digits = normalized.replace(/\D+/g, '');
    if (!digits) {
      return undefined;
    }

    const numeric = Number(digits);
    return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : undefined;
  }

  private readRecord(value: unknown): VivaRawRecord | null {
    return this.isRecord(value) ? value : null;
  }

  private readPhone(value: unknown): string | undefined {
    const normalized = this.readString(value);
    if (!normalized) {
      return undefined;
    }

    const digits = normalized.replace(/\D+/g, '');
    if (!digits) {
      return undefined;
    }

    if (digits.length === 10) {
      return `7${digits}`;
    }
    if (digits.length === 11 && digits.startsWith('8')) {
      return `7${digits.slice(1)}`;
    }
    return digits;
  }

  private isRecord(value: unknown): value is VivaRawRecord {
    return typeof value === 'object' && value !== null;
  }

  private toDateKey(dateValue: Date): string {
    const year = dateValue.getFullYear();
    const month = String(dateValue.getMonth() + 1).padStart(2, '0');
    const day = String(dateValue.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private normalizeDateKey(value?: string): string | undefined {
    const normalized = this.normalizeString(value);
    if (!normalized || !/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
      return undefined;
    }

    const parsed = new Date(`${normalized}T00:00:00`);
    return Number.isNaN(parsed.getTime()) ? undefined : normalized;
  }

  private normalizeDateKeyLoose(value?: string): string | undefined {
    const strict = this.normalizeDateKey(value);
    if (strict) {
      return strict;
    }
    const normalized = this.normalizeString(value);
    if (!normalized) {
      return undefined;
    }
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
      return undefined;
    }
    return this.toDateKey(parsed);
  }

  private dateFromKey(value: string): Date {
    return new Date(`${value}T00:00:00`);
  }

  private addDays(dateValue: Date, days: number): Date {
    const nextDate = new Date(dateValue.getTime());
    nextDate.setDate(nextDate.getDate() + days);
    return nextDate;
  }

  private buildAbortSignal(): AbortSignal | undefined {
    const abortSignalTimeout = (AbortSignal as typeof AbortSignal & {
      timeout?: (delay: number) => AbortSignal;
    }).timeout;

    return typeof abortSignalTimeout === 'function'
      ? abortSignalTimeout(this.requestTimeoutMs)
      : undefined;
  }

  private resolveWidgetIds(): string[] {
    const widgetIds = this.readStringListEnv('VIVA_END_USER_WIDGET_IDS', []);
    const singleWidgetId = this.normalizeString(process.env.VIVA_END_USER_WIDGET_ID);
    if (singleWidgetId && !widgetIds.includes(singleWidgetId)) {
      widgetIds.push(singleWidgetId);
    }
    if (widgetIds.length === 0) {
      widgetIds.push('iSkq6G');
    }
    return widgetIds;
  }

  private normalizeBaseUrl(value?: string): string | undefined {
    const normalized = this.normalizeString(value);
    return normalized ? normalized.replace(/\/+$/, '') : undefined;
  }

  private normalizeString(value?: string): string | undefined {
    const normalized = String(value ?? '').trim();
    return normalized || undefined;
  }

  private looksLikeUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value
    );
  }

  private readStringListEnv(name: string, fallback: string[]): string[] {
    const raw = String(process.env[name] ?? '').trim();
    if (!raw) {
      return fallback;
    }

    const values = raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    return values.length > 0 ? values : fallback;
  }

  private readPositiveNumberEnv(name: string, fallback: number): number {
    const parsed = Number(process.env[name] ?? '');
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return fallback;
    }
    return Math.trunc(parsed);
  }

  private readBooleanEnv(name: string, fallback: boolean): boolean {
    const raw = this.normalizeString(process.env[name])?.toLowerCase();
    if (!raw) {
      return fallback;
    }
    if (['1', 'true', 'yes', 'on'].includes(raw)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(raw)) {
      return false;
    }
    return fallback;
  }
}
