import type { Interval } from '../viva-grid';

export type ObservedSlot = Interval & { date:string; technical:boolean };
export type ObservedBooking = { key:string; outsideCourt?:true; updatedAt?:string; listedAt?:string; cancelled:boolean; slots:ObservedSlot[] };
export type ChangePage = { cursor?:string; next:string; more:boolean; bookings:ObservedBooking[] };
export type ChangeState = {
  binding:string; cursor?:string; more:boolean; pending:string[];
  checked?:number; failed?:boolean; reconciled?:number; sweep?:number;
  reason?:'CURSOR'|'DETAIL'|'PROVIDER'|'LIMIT'; failures?:number; blockedSince?:number;
};

// The cursor is UTC. Preserve sub-millisecond precision when checking progress.
export function cursorValue(value:unknown):string {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || !new Date(value).toISOString().startsWith(value.slice(0,19))) {
    throw Error('LUNDA_CURSOR');
  }
  return value.slice(0,19)+value.slice(20,-1).padEnd(9,'0');
}

export function operationalDay(now:number,offset=0) {
  return new Date(now+10800000+offset*86400000).toISOString().slice(0,10);
}

export function sweep(feed:ChangeState,now:number,days=183) {
  enqueueDays(feed,Array.from({length:days},(_,i)=>operationalDay(now,i)),now,false,days);
  feed.sweep=now;
}

export function enqueueDays(feed:ChangeState,dates:string[],now:number,urgent=false,days=183) {
  const first=operationalDay(now), last=operationalDay(now,days-1);
  feed.pending=[...new Set(urgent ? [...dates,...feed.pending] : [...feed.pending,...dates])].filter(d=>d>=first && d<=last);
}
