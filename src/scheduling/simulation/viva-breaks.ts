import { createHash } from 'node:crypto';
import { closureSlots, zavidovoCourtOneRoomId } from '../../integrations/viva/zavidovo-schedule';
import type { Preview } from './dispatch-preview';
import { operationalDay } from './observed';
import { overlaps } from '../viva-grid';

type Slot = NonNullable<Preview['desired']>;
type Evidence =
  | { state: 'UNBOUND' | 'UNKNOWN' }
  | { state: 'ACKNOWLEDGED'; origin: string; id: string; revision: number;
      date: string; checkedAt: number; breaks: unknown };
type Fields = { title: string; comment: string; roomId: string; timeFrom: string; timeTo: string };
const batch = '/api/v1/breaks/batch';
type Draft =
  | { method: 'POST'; path: typeof batch; body: [Fields] }
  | { method: 'PUT'; path: typeof batch; body: [Fields & { id: string }] }
  | { method: 'DELETE'; path: string };
type Result = { state: 'PREVIEW'; draft: Draft } | { state: 'NEEDS_BINDING' | 'REVIEW' | 'UNKNOWN' };
const review = { state: 'REVIEW' } as const;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function eligible(slot: Slot, now: number) {
  const { date, courtId, startMinute, durationMinutes } = slot;
  const midnight = Date.parse(date+'T00:00:00+03:00');
  return courtId==='court-1' && Number.isFinite(midnight) && operationalDay(midnight)===date &&
    date>=operationalDay(now) && date<=operationalDay(now,13) && midnight+startMinute*60000>now &&
    Number.isInteger(startMinute) && startMinute%30===0 && startMinute>=660 &&
    [60,90,120].includes(durationMinutes) && startMinute+durationMinutes<=1380;
}

function fields(slot: Slot, comment: string): Fields {
  const time = (m: number) => slot.date+'T'+Math.floor(m/60)+(m%60 ? ':30' : ':00')+'+03:00';
  return { title:'', comment, roomId:zavidovoCourtOneRoomId, timeFrom:time(slot.startMinute),
    timeTo:time(slot.startMinute+slot.durationMinutes) };
}

// Synthetic receipt plus an independent list read. A marker or a simulator copy alone
// never establishes ownership. Check the entire list before trusting any one row.
function matches(e: Extract<Evidence,{state:'ACKNOWLEDGED'}>, slot: Slot, comment: string, now: number) {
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

// No network, queue or retry capability. Input is a reconciled court-one plan.
// The live observation path has no receipt store and never supplies an acknowledgement.
export function rehearseVivaBreak(plan: Preview, now: number, evidence: Evidence): Result {
  const { origin, action, desired, previous, revision } = plan;
  if (plan.dispatch!=='DISABLED' || plan.target!=='VIVA' || plan.adapter!=='VIVA_TECHNICAL' ||
      !uuid.test(origin) || !Number.isSafeInteger(revision) || revision<1 ||
      plan.key!=='Zavidovo/'+origin+'/VIVA/'+revision || !Number.isSafeInteger(now) ||
      (desired && !eligible(desired,now)) || (previous && !eligible(previous,now))) return review;
  if (evidence.state==='UNKNOWN') return { state:'UNKNOWN' };
  const comment = 'PadlHub '+createHash('sha256').update('Zavidovo/court-1/LUNDA/'+origin).digest('hex').slice(0,32);
  if (action==='BLOCK') {
    if (revision!==1 || !desired || previous || evidence.state!=='UNBOUND') return review;
    return { state:'PREVIEW', draft:{ method:'POST', path:batch, body:[fields(desired,comment)] } };
  }
  if (revision<2 || !previous || (action==='MOVE' ? !desired : action!=='REMOVE' || desired)) return review;
  if (action==='MOVE' && desired && (previous.date!==desired.date || overlaps(previous,desired))) return review;
  if (evidence.state!=='ACKNOWLEDGED') return { state:'NEEDS_BINDING' };
  if (evidence.origin!==origin || evidence.revision!==revision-1 || evidence.revision<1 ||
      !matches(evidence,previous,comment,now)) return review;
  const id = evidence.id;
  if (action==='REMOVE') return { state:'PREVIEW', draft:{ method:'DELETE', path:'/api/v1/breaks/'+id } };
  if (!desired ||
      closureSlots(evidence.breaks,desired.date).some(other=>overlaps(desired,other))) return review;
  return { state:'PREVIEW', draft:{ method:'PUT', path:batch, body:[{ ...fields(desired,comment), id }] } };
}

// Only a redacted description leaves this module in the pilot report.
export function describeVivaBreak(plan: Preview, now: number) {
  const result = rehearseVivaBreak(plan,now,{ state:'UNBOUND' });
  if (result.state==='REVIEW') return { state:result.state };
  return { state:result.state, method:plan.action==='REMOVE' ? 'DELETE' : plan.action==='MOVE' ? 'PUT' : 'POST',
    path:plan.action==='REMOVE' ? '/api/v1/breaks/{id}' : batch };
}
