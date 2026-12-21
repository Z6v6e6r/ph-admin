import type { Interval } from '../viva-grid';
import type { Target } from './recovery';

type Slot = Interval & {date:string};
type Origin = Slot & {id:string; source:'CUP'|Target; revision:number; cancelled:boolean; technical:boolean; status:string};
type Copy = {origin:string; target:Target; slot:Slot; revision:number};

// A desired-state queue, never a replay log for a future production writer.
// Replacements coalesce by origin/target. No credential, transport or customer data.
export type Preview = {
  key:string; origin:string; target:Target; revision:number;
  action:'BLOCK'|'MOVE'|'REMOVE'; previous?:Slot; desired?:Slot;
  dispatch:'DISABLED'; adapter:'VIVA_TECHNICAL'|'LUNDA_PLACEHOLDER';
};
export function planCommands(entries:Origin[],copies:Copy[],prior:Preview[]):Preview[] {
  const previous=new Map(prior.map(p=>[p.origin+'/'+p.target,p]));
  const applied=new Map(copies.map(c=>[c.origin+'/'+c.target,c]));
  const plans:Preview[]=[];
  for (const e of entries) {
    for (const target of ['VIVA','LUNDA'] as const) {
      if (target===e.source) continue;
      const pair=e.id+'/'+target;
      const old=previous.get(pair), copy=applied.get(pair);
      if (e.cancelled ? !copy && old?.action!=='REMOVE' : e.technical || ['PAST','REVIEW','CONFLICT','MISSING','PENDING'].includes(e.status)) continue;
      const key='Zavidovo/'+pair+'/'+e.revision;
      if (old?.key===key) { plans.push(old); continue; }
      const before=copy && copy.revision!==e.revision ? copy.slot : undefined;
      const desired={courtId:e.courtId,date:e.date,startMinute:e.startMinute,durationMinutes:e.durationMinutes};
      plans.push({key,origin:e.id,target,revision:e.revision,dispatch:'DISABLED',
        adapter:target==='VIVA'?'VIVA_TECHNICAL':'LUNDA_PLACEHOLDER',
        action:e.cancelled?'REMOVE':before?'MOVE':'BLOCK',
        ...(before ? {previous:before} : {}), ...(!e.cancelled ? {desired} : {})});
    }
  }
  return plans;
}
