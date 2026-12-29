import * as assert from 'node:assert/strict';
import { LundaClub } from '../src/scheduling/lunda';
import { allowsLundaRead } from '../src/scheduling/simulation/observation-gate';
import { operationalDay, type ObservedBooking } from '../src/scheduling/simulation/observed';

const start=Date.parse('2030-01-08T06:00:00Z');
const days=Array.from({length:4},(_,i)=>operationalDay(start,i));
const courts=Array.from({length:6},(_,i)=>({uid:'fixture-court-'+i,number:i+1,active:true,
  name:i===5?'Сингл корт №1':'Корт №'+(i+1)}));
const mapping=new Map(courts.map((court,i)=>['court-'+(i+1),court.uid]));
const version='2030-01-08T05:30:00.010Z';
const reply=(result:unknown)=>Response.json({result});
const real=Date.now;
type Sample={date:string;bookings:ObservedBooking[]};

function fixture(fault='',limit=100,lag=true) {
  let now=start;
  Date.now=()=>now;
  const calls:string[]=[];
  const controls:boolean[]=[];
  const rows=Array.from({length:12},(_,i)=>{
    const date=days[Math.floor(i/3)];
    const outside=fault==='exclusive-end' && i===11;
    const night=!i || (fault==='last-night' && i===11);
    const begin=outside?operationalDay(start,4)+'T00:00:00':date+(night?'T23:30:00':'T11:00:00');
    const end=outside?operationalDay(start,4)+'T01:00:00':night?
      operationalDay(start,Math.floor(i/3)+1)+'T00:30:00':date+'T12:00:00';
    const row={uid:'fixture-'+i,externalId:'fixture-origin-'+i,status:'NOT_PAID',begin,end,updatedAt:fault==='no-version'?undefined:version,
      placeholder:true,totalPrice:0,payedSum:0};
    const slot={courtUid:courts[fault==='court' && !i ? 5 : i%6].uid,begin,duration:60};
    const full={...row,updatedAt:fault==='no-version'?undefined:lag?'2030-01-08T05:30:00.001Z':version,
      customer:{name:'fixture-name',phone:'fixture-phone'},forSplitGame:false,payments:[],extraServices:[],slots:[slot]};
    return {row,full};
  });
  const transport:typeof fetch=async(target,init)=>{
    assert(init && init.method==='GET' && !init.body);
    const url=new URL(String(target)),op=url.pathname.split('/').pop()!;
    calls.push(op);
    if(op==='courts') return reply(courts);
    if(op==='load'){
      const hit=rows.find(v=>v.row.uid===url.searchParams.get('uid'))!;
      if(fault==='missing') return new Response(null,{status:404});
      const updatedAt='2030-01-08T05:31:00Z';
      if(fault==='next-day') return reply({...hit.full,updatedAt,slots:[{...hit.full.slots[0],begin:'2030-01-12T10:00:00'}]});
      if(fault==='outside') return reply({...hit.full,updatedAt,slots:[{...hit.full.slots[0],begin:'2030-02-01T10:00:00'}]});
      if(fault==='cancel') return reply({...hit.full,updatedAt,status:'CANCELLED',slots:[]});
      return reply(hit.full);
    }
    assert.equal(op,'bookings');
    controls.push(allowsLundaRead(target,init));
    const q=url.searchParams;
    assert.equal(q.get('limit'),'100');
    const offset=Number(q.get('offset'));
    const all=rows.map(v=>v.row).filter(r=>fault==='exclusive-end' || r.begin>=q.get('dateFrom')! && r.begin<q.get('dateTo')!);
    const items=all.slice(offset,offset+limit);
    if(fault==='duplicate' && offset) items[0]=all[0];
    if(fault==='empty' && offset) return reply({items:[],hasNext:false});
    if(fault==='truncated') return reply({items:items.slice(1),hasNext:false});
    if(fault==='expired') now+=22000;
    return reply({items,hasNext:all.length>offset+items.length});
  };
  const make=(mode:'observe'|'mirror',shared:boolean)=>new LundaClub(mode,'fixture-range',mapping,'Zavidovo',
    async()=>{now+=200;},transport,shared?'fixture-unused':undefined);
  return {club:make('observe',true),make,calls,controls};
}

async function test(){
  for(const lag of [false,true]){
    const direct=fixture('',100,lag);
    const samples:Sample[]=[];
    for(const date of days) samples.push({date,bookings:await direct.club.observedDay(date)});
    assert(direct.controls.every(Boolean));
    const batch=fixture('',100,lag);
    assert.deepEqual(await batch.club.compareControlRange(samples),{days:4,mismatches:0});
    assert.deepEqual(batch.controls,[false],'existing 48-hour gate remains closed for wider controls');
    assert.equal(direct.calls.length,lag?47:26);
    assert.equal(batch.calls.length,lag?26:14);
    if(!lag) continue;
    const pages=fixture('',5);
    assert.deepEqual(await pages.club.compareControlRange(samples),{days:4,mismatches:0});
    assert.equal(pages.controls.length,3);
    const crossed=fixture('court');
    assert.deepEqual(await crossed.club.compareControlRange(samples.slice(0,2)),{days:2,mismatches:2},
      'a hidden court move changes both halves of a midnight booking');
    assert.equal((await fixture('truncated').club.compareControlRange(samples)).mismatches,2);
    const late=fixture('last-night');
    const nights:Sample[]=[];
    for(const date of days) nights.push({date,bookings:await late.club.observedDay(date)});
    assert.equal((await late.club.compareControlRange(nights)).mismatches,0);
    for(const fault of ['no-version','next-day','exclusive-end']){
      await assert.rejects(fixture(fault).club.compareControlRange(days.map(date=>({date,bookings:[]}))));
    }
    for(const fault of ['duplicate','empty','expired','missing','cancel','outside']){
      await assert.rejects(fixture(fault,5).club.compareControlRange(samples),fault);
    }
    const blocked=fixture();
    for(const invalid of [[],samples.slice(0,1),[...samples,samples[0]],[samples[0],samples[2]],
      [samples[0],samples[0]],samples.map(s=>({...s,date:'2030-02-30'})),
      samples.map(s=>({...s,bookings:s.bookings.concat(s.bookings)}))]){
      await assert.rejects(blocked.club.compareControlRange(invalid));
    }
    const missingVersion=structuredClone(samples);
    delete missingVersion[0].bookings[0].updatedAt;
    await assert.rejects(blocked.club.compareControlRange(missingVersion));
    await assert.rejects(blocked.make('observe',false).compareControlRange(samples));
    await assert.rejects(blocked.make('mirror',true).compareControlRange(samples));
    assert.deepEqual(blocked.calls,[]);
  }
}
test().finally(()=>{Date.now=real;}).catch(error=>{console.error(error);process.exitCode=1;});
