import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { CommunityResultsWindow } from './community-results-export';

export const POINTS_VERSION = 'community-rating-v2.0.0';
const unavailable = () => new ServiceUnavailableException('RESULTS_EXPORT_RATING_NOT_READY');

export function pointsMonth(id: string, window: CommunityResultsWindow, raw = process.env.COMMUNITY_POINTS_IDS) {
  if (!raw || window.period !== 'month' || window.nowTs < Date.parse('2027-01-01T00:00:00+03:00')) return null;
  let ids: unknown;
  try { ids = JSON.parse(raw); } catch { throw unavailable(); }
  if (!Array.isArray(ids) || !ids.every(item => typeof item === 'string' && item && item === item.trim())) throw unavailable();
  return ids.includes(id) ? new Date(window.nowTs + 10800000).toISOString().slice(0, 7) : null;
}

type Row = {
  playerName: string; playerId?: string; rank: number; overallScore: number; tournamentsPlayed: number;
  monthlyPoints: { wins: number };
};
export interface PointsSnapshot {
  communityId: string; period: string; month: string; tab: string; calculationVersion: string;
  prewarm: boolean; updatedAtTs: number; updatedAt: string; rows: Row[]; leagueTables: Array<{id: string; name: string; rows: Row[]}>;
}

export function exportPoints(id: string, month: string, doc: PointsSnapshot | null,
  window: CommunityResultsWindow, division: unknown) {
  if (!doc || doc.communityId !== id || doc.calculationVersion !== POINTS_VERSION || window.period !== 'month'
    || doc.tab !== 'overall' || doc.period !== 'month:' + month || doc.month !== month
    || !Array.isArray(doc.rows) || !Array.isArray(doc.leagueTables) || !Number.isFinite(doc.updatedAtTs)
    || Date.parse(doc.updatedAt) !== doc.updatedAtTs || doc.updatedAtTs > window.nowTs ||
    (doc.rows.length && doc.updatedAtTs < window.startTs!)) throw unavailable();
  const tables = doc.leagueTables;
  if (tables.some(t => !t || typeof t.id !== 'string' || typeof t.name !== 'string' || !Array.isArray(t.rows))
    || new Set(tables.map(t => t.id)).size !== tables.length) throw unavailable();
  if (doc.prewarm ? (doc.rows.length || tables.some(t => t.rows.length) || window.nowTs - window.startTs! > 2700000)
    : (doc.updatedAtTs < window.startTs! || window.nowTs - doc.updatedAtTs > 2700000)) throw unavailable();
  if (tables.length > 1 && division === undefined && !window.details) {
    throw new BadRequestException('RESULTS_EXPORT_DIVISION_REQUIRED');
  }
  const selected = division === undefined ? tables[0] : tables.find(t => t.id === division);
  if (division !== undefined && !selected) throw new BadRequestException('RESULTS_EXPORT_INVALID_DIVISION');
  const needsSelection = tables.length > 1 && division === undefined;
  const rows = needsSelection ? [] : selected ? selected.rows : doc.rows;
  const output = rows.slice(0, window.places).map((row, i) => {
    const previous = rows[i - 1];
    const won = row?.monthlyPoints?.wins;
    if (!row || typeof row.playerName !== 'string' || !Number.isSafeInteger(row.overallScore)
      || !Number.isInteger(row.tournamentsPlayed) || row.tournamentsPlayed < 1
      || !Number.isInteger(won) || won < 0 || won > row.tournamentsPlayed
      || (previous && (previous.overallScore < row.overallScore ||
        (previous.overallScore === row.overallScore && previous.monthlyPoints.wins < won)))) throw unavailable();
    const tied = previous && previous.overallScore === row.overallScore && previous.monthlyPoints.wins === won;
    if (row.rank !== (tied ? previous.rank : i + 1)) throw unavailable();
    const name = row.playerName.trim();
    return {
      rank: row.rank, name: !name || name === row.playerId || name.replace(/\D/g, '').length >= 10 ? 'Игрок ' + row.rank : name,
      score: row.overallScore,
      ...(window.details === 'templates-v1' ? { statistics: { tournamentsPlayed: row.tournamentsPlayed, tournamentsWon: won } } : {})
    };
  });
  return {
    communityId: id, period: window.period, timeZone: 'Europe/Moscow', calculationVersion: POINTS_VERSION,
    dataAsOf: doc.updatedAt, rangeFrom: new Date(window.startTs!).toISOString(),
    rangeToExclusive: new Date(window.endExclusiveTs).toISOString(), rows: output,
    ...(selected && window.details === 'templates-v1' ? {
      division: needsSelection ? null : selected.id, divisions: tables.map(t => ({id: t.id, name: t.name}))
    } : {})
  };
}
