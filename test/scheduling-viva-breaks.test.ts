import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ZAVIDOVO_STUDIO_ID } from '../src/integrations/viva/viva-admin.service';
import { zavidovoCourtOneRoomId } from '../src/integrations/viva/zavidovo-schedule';
import { planCommands, Preview } from '../src/scheduling/simulation/dispatch-preview';
import { describeVivaBreak, rehearseVivaBreak } from '../src/scheduling/simulation/viva-breaks';

const now=Date.parse('2030-12-24T05:30:00Z'), date='2030-12-24';
const origin=randomUUID(), id=randomUUID();
const first={courtId:'court-1',date,startMinute:720,durationMinutes:90};
const second={...first,startMinute:1290};
const booking={id:origin,source:'LUNDA' as const,technical:false,cancelled:false,status:'SIMULATED'};
const copy=(slot:typeof first,revision:number)=>({origin,target:'VIVA' as const,revision,slot});
const [create]=planCommands([{...booking,...first,revision:1}],[],[]);
const [move]=planCommands([{...booking,...second,revision:2}],[copy(first,1)],[create]);
const [remove]=planCommands([{...booking,...second,cancelled:true,status:'CANCELLED',revision:3}],[copy(second,2)],[move]);
const unbound={state:'UNBOUND' as const};
const result=rehearseVivaBreak(create,now,unbound);
assert(result.state==='PREVIEW' && result.draft.method==='POST');
const {comment}=result.draft.body[0];
assert.match(comment,/^PadlHub [a-f0-9]{32}$/);
const fields={title:'',roomId:zavidovoCourtOneRoomId,comment,
  timeFrom:date+'T12:00+03:00',timeTo:date+'T13:30+03:00'};
const path='/api/v1/breaks/batch';
assert.deepEqual(result.draft,{method:'POST',path,body:[fields]});
assert.deepEqual(rehearseVivaBreak(create,now,unbound),result);
const row={...fields,id,studioId:ZAVIDOVO_STUDIO_ID,canceled:false,timeFrom:date+'T09:00:00Z'};
const ack={state:'ACKNOWLEDGED' as const,origin,id,revision:1,date,checkedAt:now,breaks:[row]};
const updated={...fields,id,timeFrom:date+'T21:30+03:00',timeTo:date+'T23:00+03:00'};
assert.deepEqual(rehearseVivaBreak(move,now,ack),{state:'PREVIEW',draft:{method:'PUT',path,body:[updated]}});
const after={...ack,revision:2,breaks:[{...row,...updated}]};
assert.deepEqual(rehearseVivaBreak(remove,now,after),{state:'PREVIEW',draft:{method:'DELETE',path:'/api/v1/breaks/'+id}});
for (const p of [create,move,remove]) {
  assert.deepEqual(rehearseVivaBreak(p,now,{state:'UNKNOWN'}),{state:'UNKNOWN'});
  const report=JSON.stringify(describeVivaBreak(p,now));
  for (const value of [id,origin,comment,fields.roomId,'body']) assert(!report.includes(value));
}
for (const [plan,proof] of [[move,ack],[remove,after]] as const) {
  assert.deepEqual(rehearseVivaBreak(plan,now,unbound),{state:'NEEDS_BINDING'});
  const original=proof.breaks[0];
  for (const change of [{origin:randomUUID()},{id:randomUUID()},{revision:0},{checkedAt:now-60001},
    {date:'2030-12-23'},{checkedAt:now+1},{breaks:[]},{breaks:[original,original]},
    {breaks:[original,{...original,id:randomUUID(),comment:'other'}]},
    {breaks:[original,{...original,id:randomUUID(),timeFrom:date+'T15:00+03:00',timeTo:date+'T16:00+03:00'}]},
    ...[{id:randomUUID()},{title:'changed'},{comment:'changed'},{canceled:true},{isCanceled:true},
      {roomId:randomUUID()},{studioId:randomUUID()},{courtId:randomUUID()},{roomPartGroupId:randomUUID()},
      {timeTo:date+'T16:00+03:00'},{deletedAt:date}].map(delta=>({breaks:[{...original,...delta}]}))]) {
    assert.deepEqual(rehearseVivaBreak(plan,now,{...proof,...change}),{state:'REVIEW'});
  }
}
assert.deepEqual(rehearseVivaBreak(create,now,ack),{state:'REVIEW'});
assert.deepEqual(rehearseVivaBreak(move,now,{...ack,breaks:[row,{...row,...updated,id:randomUUID(),comment:'busy'}]}),{state:'REVIEW'});
for (const patch of [{date:'2030-12-32'},{date:'2031-01-07'},{courtId:'court-6'},{startMinute:600},
  {startMinute:721},{durationMinutes:0},{durationMinutes:30},{startMinute:1320}]) {
  assert.deepEqual(rehearseVivaBreak({...create,desired:{...first,...patch}},now,unbound),{state:'REVIEW'});
}
for (const patch of [{key:'wrong'},{target:'LUNDA'},{adapter:'LUNDA_PLACEHOLDER'},{previous:first},
  {revision:2,key:'Zavidovo/'+origin+'/VIVA/2'}] as Partial<Preview>[]) {
  assert.deepEqual(rehearseVivaBreak({...create,...patch},now,unbound),{state:'REVIEW'});
}
assert.deepEqual(rehearseVivaBreak(create,Date.parse(date+'T09:00:00Z'),unbound),{state:'REVIEW'});
console.log('Viva break rehearsal: batch create, same-id move, single delete, stale/foreign/unknown fail closed: OK');
