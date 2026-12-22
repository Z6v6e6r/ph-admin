import { createHash } from 'node:crypto';
import { closureSlots, mirrorRoom } from '../integrations/viva/zavidovo-schedule';
import type { Interval } from './viva-grid';
import { operationalDay } from './simulation/observed';
import { overlaps } from './viva-grid';

export type MirrorSlot = Interval & {date:string};
type Slot = MirrorSlot;
export type BreakChange = {origin:string;revision:number;action:'BLOCK'|'MOVE'|'REMOVE';previous?:Slot;desired?:Slot};
type Evidence =
  | { state: 'UNBOUND' | 'UNKNOWN' }
  | { state: 'ACKNOWLEDGED'; origin: string; id: string; revision: number;
      date: string; checkedAt: number; breaks: unknown };
type Fields = { title: string; comment: string; roomId: string; timeFrom: string; timeTo: string };
export const batch = '/api/v1/breaks/batch';
export type BreakDraft =
  | { method: 'POST'; path: typeof batch; body: [Fields] }
  | { method: 'PUT'; path: typeof batch; body: [Fields & { id: string }] }
  | { method: 'DELETE'; path: string };
type Result = { state: 'PREVIEW'; draft: BreakDraft } | { state: 'NEEDS_BINDING' | 'REVIEW' | 'UNKNOWN' };
const review = { state: 'REVIEW' } as const;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function eligible(slot: Slot, now: number) {
  const { date, courtId, startMinute, durationMinutes } = slot;
  const midnight = Date.parse(date+'T00:00:00+03:00');
  return /^court-[1-6]$/.test(courtId) && Number.isFinite(midnight) && operationalDay(midnight)===date &&
    date>=operationalDay(now) && date<=operationalDay(now,13) && midnight+startMinute*60000>now &&
    Number.isInteger(startMinute) && startMinute%30===0 && startMinute>=660 &&
    [60,90,120].includes(durationMinutes) && startMinute+durationMinutes<=1380;
}

function fields(slot: Slot, comment: string): Fields {
  const time = (m: number) => slot.date+'T'+Math.floor(m/60)+(m%60 ? ':30' : ':00')+'+03:00';
  return { title:'', comment, roomId:mirrorRoom(slot.courtId), timeFrom:time(slot.startMinute),
    timeTo:time(slot.startMinute+slot.durationMinutes) };
}

// A private receipt plus an independent list read. A marker or a simulator copy alone
// never establishes ownership. Check the entire list before trusting any one row.
export function matchesBreak(e: Extract<Evidence,{state:'ACKNOWLEDGED'}>, slot: Slot, comment: string, now: number) {
  if (!uuid.test(e.id) || !Number.isSafeInteger(e.checkedAt) || e.checkedAt>now || now-e.checkedAt>60000 ||
      e.date!==slot.date || !Array.isArray(e.breaks)) return false;
  try {
    const active = closureSlots(e.breaks,e.date);
    const rows = e.breaks.filter(row=>row.comment===comment);
    if (rows.length!==1 || rows[0].id!==e.id || rows[0].title!=='' || rows[0].canceled!==false) return false;
    const [found] = closureSlots(rows,e.date);
    return found?.courtId===slot.courtId && found.startMinute===slot.startMinute &&
      found.durationMinutes===slot.durationMinutes && active.filter(other=>overlaps(slot,other)).length===1;
  } catch { return false; }
}


export function breakMarker(origin:string) {
  return 'PadlHub '+createHash('sha256').update('Zavidovo/mirror/LUNDA/'+origin).digest('hex').slice(0,32);
}

export function prepareBreak(change: BreakChange, now: number, evidence: Evidence): Result {
  const {origin,action,desired,previous,revision}=change;
  if (!uuid.test(origin) || !Number.isSafeInteger(revision) || revision<1 || !Number.isSafeInteger(now) ||
      (desired && !eligible(desired,now)) || (previous && !eligible(previous,now))) return review;
  if (evidence.state==='UNKNOWN') return { state:'UNKNOWN' };
  const comment = breakMarker(origin);
  if (action==='BLOCK') {
    if (revision!==1 || !desired || previous || evidence.state!=='UNBOUND') return review;
    return { state:'PREVIEW', draft:{ method:'POST', path:batch, body:[fields(desired,comment)] } };
  }
  if (revision<2 || !previous || (action==='MOVE' ? !desired : action!=='REMOVE' || desired)) return review;
  if (action==='MOVE' && desired && (previous.date!==desired.date || overlaps(previous,desired))) return review;
  if (evidence.state!=='ACKNOWLEDGED') return { state:'NEEDS_BINDING' };
  if (evidence.origin!==origin || evidence.revision!==revision-1 || evidence.revision<1 ||
      !matchesBreak(evidence,previous,comment,now)) return review;
  const id = evidence.id;
  if (action==='REMOVE') return { state:'PREVIEW', draft:{ method:'DELETE', path:'/api/v1/breaks/'+id } };
  if (!desired ||
      closureSlots(evidence.breaks,desired.date).some(other=>overlaps(desired,other))) return review;
  return { state:'PREVIEW', draft:{ method:'PUT', path:batch, body:[{ ...fields(desired,comment), id }] } };
}
