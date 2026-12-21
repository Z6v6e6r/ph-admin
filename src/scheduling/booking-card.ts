import { BadRequestException } from '@nestjs/common';
import type { ScheduleOccurrenceView } from './scheduling.types';
import { Interval, overlaps, VivaGrid } from './viva-grid';

const activities = ['COURT_RENTAL','OPEN_GAME','PERSONAL_TRAINING','GROUP_TRAINING','TOURNAMENT'] as const;
const payments = ['UNPAID','PARTIAL','PAID','FREE'] as const;

export function bookingCard(input: unknown) {
  function valid(condition: unknown): asserts condition {
    if (!condition) throw new BadRequestException({
      code:'SCHEDULE_CARD_INVALID', message:'Проверьте клиента, телефон, вид занятия, состав, стоимость и оплату'
    });
  }
  valid(input && typeof input === 'object' && !Array.isArray(input));
  const row = input as Record<string,unknown>;
  const fields = ['version','customer','phone','activity','participants','coach','priceKopecks','payment','note'];
  valid(Object.keys(row).length === fields.length && fields.every(k=>Object.prototype.hasOwnProperty.call(row,k)));
  function text(key: string, max: number) {
    const value = row[key];
    valid(typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f<>]/.test(value));
    return value.trim();
  }
  const customer = text('customer',80);
  const phone = text('phone',24);
  const coach = text('coach',80);
  const note = text('note',300);
  const {version, participants,priceKopecks} = row;
  const activity = activities.find(v=>v===row.activity);
  const payment = payments.find(v=>v===row.payment);
  valid(customer && activity && payment && (!phone || (/^\+?[\d ()-]+$/.test(phone) && /^\d{10,15}$/.test(phone.replace(/\D/g,'')))));
  valid(typeof version === 'number' && Number.isSafeInteger(version) && version>=0);
  valid(typeof participants === 'number' && Number.isInteger(participants) && participants>=1 && participants<=100);
  valid(typeof priceKopecks === 'number' && Number.isSafeInteger(priceKopecks) && priceKopecks>=0 &&
    priceKopecks<=999999999 && (priceKopecks===0)===(payment==='FREE'));
  return {version, fields:{customer,phone,activity,participants,coach,priceKopecks,payment,note}};
}

export type CardFields = ReturnType<typeof bookingCard>['fields'];
export type Availability = 'OFFER' | 'CLOSED' | 'BUSY' | 'NOT_OFFERED' | 'UNAVAILABLE';

// Review the full original interval before masking local holds in the day view.
export function assessHold(slot: Interval, grid: VivaGrid, local: ScheduleOccurrenceView[], lunda?:{available:boolean;busy:(Interval & {technical?:boolean})[]}): Availability {
  const match = (s:Interval) => overlaps(slot,s);
  if (lunda?.busy.some(s=>match(s) && s.technical)) return 'CLOSED';
  if (lunda?.busy.some(match)) return 'BUSY';
  if (grid.busy.some(s=>match(s) && s.kind==='closure') || grid.conflicts.some(s=>match(s) && s.closed) ||
      local.some(s=>match(s) && s.type==='TECHNICAL_CLOSURE')) return 'CLOSED';
  if (grid.busy.some(match) || grid.conflicts.some(match) || local.some(match)) return 'BUSY';
  const age = Date.now()-Date.parse(grid.checkedAt ?? '');
  if (lunda?.available===false || !grid.available || grid.stale || !(age>=0 && age<=60000) || !grid.closuresVerified ||
      grid.unverifiedCourts.includes(slot.courtId)) return 'UNAVAILABLE';
  return grid.reviewStarts.some(s=>s.courtId===slot.courtId && s.startMinute===slot.startMinute &&
    s.durationMinutes>=slot.durationMinutes) ? 'OFFER' : 'NOT_OFFERED';
}
