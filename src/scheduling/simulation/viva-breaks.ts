import type { Preview } from './dispatch-preview';
import { batch, prepareBreak } from '../viva-break-command';

// No transport or receipt store in the observation path.
export function rehearseVivaBreak(plan: Preview, now: number, evidence: Parameters<typeof prepareBreak>[2]) {
  if ([plan.previous,plan.desired].some(s=>s && (s.courtId!=='court-1' || s.startMinute%30!==0)) ||
      plan.dispatch!=='DISABLED' || plan.target!=='VIVA' || plan.adapter!=='VIVA_TECHNICAL' ||
      plan.key!=='Zavidovo/'+plan.origin+'/VIVA/'+plan.revision) return {state:'REVIEW'} as const;
  return prepareBreak(plan,now,evidence);
}

// Only a redacted description leaves this module in the pilot report.
export function describeVivaBreak(plan: Preview, now: number) {
  const result = rehearseVivaBreak(plan,now,{ state:'UNBOUND' });
  if (result.state==='REVIEW') return { state:result.state };
  return { state:result.state, method:plan.action==='REMOVE' ? 'DELETE' : plan.action==='MOVE' ? 'PUT' : 'POST',
    path:plan.action==='REMOVE' ? '/api/v1/breaks/{id}' : batch };
}
