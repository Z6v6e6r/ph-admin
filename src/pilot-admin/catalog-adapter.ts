import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';

interface Operator {
  tenantId: string;
  user: RequestUser;
  scheduleWriteStationIds: readonly string[];
}
interface Binding {
  tenantId: string;
  cupStationKey: string;
  station: { id: string };
  court: { id: string };
}
interface Slot {
  startsAt: string; endsAt: string; amountMinor: number; priceVersion: number; currency: 'RUB';
}
interface Schedule {
  stationId: string; courtId: string; serviceId: string; serviceVersion: number;
  categoryId: string; directionId: string; poolVersion: number; expectedVersion: number;
  timeZone: string; mode: 'PREBLOCKED'; slots: Slot[];
}
interface View {
  stationId: string; station: string; address: string | null; timeZone: string;
  courtId: string; court: string; courtKind: string; capacity: number;
  category: string; direction: string; service: string; serviceVersion: number;
  receiptName: string; seller: string; sellerProfileVersion: number;
  durationMinutes: number; cancellationTerms: string; poolVersion: number;
  expectedVersion: number; slots: Slot[]; revision: string;
}
interface Publisher {
  publish(schedule: Schedule, key: string): Promise<unknown>;
}
interface Result {
  stationId: string; courtId: string; version: number; publishedAt: string;
}

// Structural boundary for C02 catalogView / publishSchedule. The module and its
// owner read are supplied together after integration, never by request JSON.
export interface CatalogOwner {
  read(actor: Operator, cupStationKey: string): Promise<View>;
  publish(actor: Operator, cupStationKey: string, draft: unknown, key: string, check: () => void): Promise<Result>;
}

export function bindCatalog<B extends Binding>(
  module: {
    catalogView(actor: Operator, source: B): View;
    publishSchedule(actor: Operator, source: B, draft: unknown, key: string, owner: Publisher): Promise<Result>;
  },
  read: () => Promise<B>,
  desk: Publisher
): CatalogOwner {
  async function source(actor: Operator, cupStationKey: string) {
    const data = await read();
    if (data.tenantId !== actor.tenantId || data.cupStationKey !== cupStationKey ||
        actor.scheduleWriteStationIds.length !== 1 || actor.scheduleWriteStationIds[0] !== data.station.id) {
      throw new ForbiddenException();
    }
    return data;
  }
  return {
    async read(actor, station) {
      return module.catalogView(actor, await source(actor, station));
    },
    async publish(actor, station, draft, key, check) {
      const current = await source(actor, station);
      try {
        return await module.publishSchedule(actor, current, draft, key, {
          publish(schedule, idempotencyKey) {
            check();
            if (schedule.stationId !== current.station.id || schedule.courtId !== current.court.id ||
                schedule.mode !== 'PREBLOCKED' || idempotencyKey !== key) throw new ForbiddenException();
            return desk.publish(schedule, key);
          }
        });
      } catch (error) {
        if (error instanceof Error && ['CATALOG_STALE', 'CATALOG_DRAFT_INVALID', 'CATALOG_ARCHIVED',
          'CATALOG_SLOT_INVALID', 'CATALOG_BINDING_INVALID'].includes(error.message)) throw new ConflictException();
        throw error;
      }
    }
  };
}

// Only fields consumed by phab-pilot-catalog.js. Owner objects may carry
// private metadata even when their TypeScript interfaces do not mention it.
export function catalogProjection(view: View) {
  const { stationId, station, address, timeZone, courtId, court, courtKind, capacity,
    category, direction, service, serviceVersion, receiptName, seller, sellerProfileVersion,
    durationMinutes, cancellationTerms, poolVersion, expectedVersion, revision } = view;
  return { stationId, station, address, timeZone, courtId, court, courtKind, capacity,
    category, direction, service, serviceVersion, receiptName, seller, sellerProfileVersion,
    durationMinutes, cancellationTerms, poolVersion, expectedVersion, revision,
    slots: view.slots.map(({ startsAt, endsAt, amountMinor, priceVersion, currency }) =>
      ({ startsAt, endsAt, amountMinor, priceVersion, currency })) };
}
