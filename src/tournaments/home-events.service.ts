import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Collection } from 'mongodb';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { VivaRequestGovernorService } from '../integrations/viva/viva-request-governor.service';
import { TournamentsService } from './tournaments.service';
import { TournamentsPersistenceService } from './tournaments-persistence.service';
import { DAY, HOME_TENANT, homeDates, moscowDate, HomeScheduleDay, projectExercises, projectTournaments, mergeRegions } from './home-events';

const MAX_AGE = 10 * 60_000;
const LEASE_MS = 30_000;
// Bound storage without a TTL migration. Each date in the 15-day window has a distinct slot.
function slot(date: string) {
  return HOME_TENANT + ':' + (Date.parse(date) / DAY % 16);
}

export async function publishDay(collection: Collection<HomeScheduleDay>, date: string,
  read: () => Promise<unknown>, now = Date.now) {
  const started = now();
  const index = homeDates(started).indexOf(date);
  if (index < 0) throw Error('SCHEDULE_DATE');
  const match = { _id: slot(date), tenant_id: HOME_TENANT };
  const lease = randomUUID();
  const interval = index < 3 ? 55_000 : 175_000;
  try {
    const claim = await collection.updateOne({
      ...match,
      $and: [
        { $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: started } }] },
        { $or: [{ retryAfter: { $exists: false } }, { retryAfter: { $lte: started } }] },
        { $or: [{ date: { $exists: false } }, { date: { $lt: date } },
          { date, refreshedAt: { $lte: started - interval } }] }
      ]
    }, { $set: { lease, leaseUntil: started + LEASE_MS } }, { upsert: true, maxTimeMS: 2000 });
    if (!claim.modifiedCount && !claim.upsertedCount) return 'skipped';
  } catch (e) {
    // A competing lease, a newer slot or a still-fresh day owns the same unique _id.
    if ((e as {code?:number})?.code === 11000) return 'skipped';
    throw e;
  }
  try {
    const exercises = projectExercises(await read(), date);
    if (exercises.length > 500) throw Error('SCHEDULE_TOO_LARGE');
    const refreshedAt = now();
    const result = await collection.updateOne({ ...match, lease, leaseUntil: { $gt: refreshedAt } },
      { $set: { date, refreshedAt, exercises }, $unset: { lease: '', leaseUntil: '', retryAfter: '' } },
      { maxTimeMS: 2000, writeConcern: { w: 'majority', wtimeoutMS: 3000 } });
    return result.modifiedCount === 1 ? 'published' : 'superseded';
  } catch (e) {
    const delay = Math.min(86_400_000, Math.max(60_000, Number((e as {retryAfterMs?:number})?.retryAfterMs) || 0));
    await collection.updateOne({ ...match, lease },
      { $set: { retryAfter: now() + delay }, $unset: { lease: '', leaseUntil: '' } }, { maxTimeMS: 2000 });
    throw e;
  }
}

@Injectable()
export class HomeEventsService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private publishing?: Promise<void>;
  private tournamentTimer?: NodeJS.Timeout;
  private pausedUntil = 0;
  private next = 0;
  private readonly logger = new Logger(HomeEventsService.name);

  constructor(private readonly store: TournamentsPersistenceService, private readonly viva: VivaAdminService,
    private readonly governor: VivaRequestGovernorService, private readonly tournaments: TournamentsService) {}

  onModuleInit() {
    if (process.env.CUP_HOME_EVENTS_REFRESH_ENABLED !== 'true' || !this.store.isEnabled()) return;
    this.tournamentTimer = setInterval(() => this.publishTournaments(), 60_000);
    this.tournamentTimer.unref();
    this.publishTournaments();
    this.timer = setInterval(() => this.tick(), 4000);
    this.timer.unref();
    this.tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    clearInterval(this.tournamentTimer);
    await Promise.all([this.running, this.publishing]);
  }

  // Materialize the CUP public list separately, so a failed exercise day cannot
  // block tournament publication. This path reads only CUP data and its existing snapshot.
  private publishTournaments() {
    if (this.publishing) return;
    const refreshedAt = Date.now();
    const dates = homeDates(refreshedAt);
    this.publishing = (async () => {
      const collection = await this.store.homeScheduleDays();
      const { validUntil, items } = await this.tournaments.homeWindow(dates, refreshedAt);
      const rows = projectTournaments(items, dates);
      if (rows.length > 3500 || Buffer.byteLength(JSON.stringify(rows)) > 3500000)
        throw Error('TOURNAMENT_WINDOW_TOO_LARGE');
      await collection.updateOne({
        _id: HOME_TENANT + ':tournaments', tenant_id: HOME_TENANT,
        $or: [{ refreshedAt: { $lt: refreshedAt } }, { refreshedAt: { $exists: false } }]
      }, { $set: { refreshedAt, tournamentWindow: { validUntil, rows } } },
        { upsert: true, maxTimeMS: 2000, writeConcern: { w: 'majority', wtimeoutMS: 3000 } });
      this.logger.log({ event: 'home_tournaments_published', coveredDays: Object.keys(validUntil).length });
    })().catch((e: unknown) => {
      if ((e as {code?:number})?.code !== 11000) this.logger.warn({ event: 'home_tournaments_publish_failed' });
    }).finally(() => { this.publishing = undefined; });
  }

  private tick() {
    if (this.running || Date.now() < this.pausedUntil) return;
    const dates = homeDates(Date.now());
    const date = dates[this.next++ % dates.length];
    this.running = this.store.homeScheduleDays()
      .then(days => publishDay(days, date, () => this.governor.run({
        key: 'home-schedule:' + date, bucket: 'home-schedule', priority: 'catalog', timeoutMs: 9000,
        execute: async signal => {
          // The governor clears its deadline when execute settles. Keep the
          // deadline alive for the sibling transport even if one region fails early.
          // Lyubertsy and Zavidovo are absent from the network feed. Use two
          // bounded batches and the same deadline for the whole publication.
          const payloads: unknown[] = [];
          for (const pair of [['default', 'spb'], ['Lyubertsy', 'Zavidovo']] as const) {
            signal.throwIfAborted();
            const results = await Promise.allSettled(pair.map(region =>
              this.viva.homeScheduleExercises(date, signal, region)));
            for (const result of results) {
              if (result.status === 'rejected') throw result.reason;
              payloads.push(result.value);
            }
          }
          return mergeRegions(payloads, date);
        }
      })))
      .then(outcome => {
        if (outcome !== 'skipped') this.logger.log({ event: 'home_schedule_refresh', date, outcome });
      })
      .catch((e: unknown) => {
        const after = Number((e as {retryAfterMs?:number})?.retryAfterMs);
        if (after > 0) this.pausedUntil = Date.now() + Math.min(after, DAY);
        this.logger.warn({ event: 'home_schedule_refresh_failed', date });
      })
      .finally(() => { this.running = undefined; });
  }

  // This method never schedules work, even on a miss or on a disabled worker.
  async read(dates: readonly string[], now: number) {
    const days = await this.store.homeScheduleDays();
    const tournamentId = HOME_TENANT + ':tournaments';
    const rows = await days.find({ _id: { $in: [...dates.map(slot), tournamentId] }, tenant_id: HOME_TENANT,
      refreshedAt: { $gt: now - MAX_AGE, $lte: now + 5000 } },
      { maxTimeMS: 1500 }).toArray();
    const window = rows.find(row => row._id === tournamentId && row.tenant_id === HOME_TENANT &&
      row.refreshedAt && row.refreshedAt > now - MAX_AGE && row.refreshedAt <= now + 5000)?.tournamentWindow;
    const validDates = dates.filter(date => (window?.validUntil[date] ?? 0) > now);
    const schedule = rows.flatMap(row => {
      if (!row.date || !dates.includes(row.date) || row._id !== slot(row.date) ||
          row.tenant_id !== HOME_TENANT || !row.refreshedAt || !Array.isArray(row.exercises) ||
          row.refreshedAt <= now - MAX_AGE || row.refreshedAt > now + 5000) return [];
      return [{ date: row.date, refreshedAt: row.refreshedAt, exercises: projectExercises(row.exercises, row.date) }];
    });
    const tournaments = projectTournaments(window?.rows ?? [], dates)
      .filter(t => t.localOnly || (t.startsAt && validDates.includes(moscowDate(Date.parse(t.startsAt)))))
      .map(({localOnly, ...summary}) => summary);
    return { days: schedule, tournamentsAvailable: validDates.length === dates.length, tournaments };
  }
}
