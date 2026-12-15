import { describe, expect, it } from 'vitest';
import type { CentralTask, Interval, Resource } from '../types/planning-central.types';
import { capacitySlot, schedule, type ScheduleInput } from './central-scheduler';
import { estimateDuration } from './central-estimation';
import { advanceWindow } from './of-advance';

const day = '2027-03-26';
const stamp = (time:string) => day+'T'+time+':00.000Z';
const span = (start:string,end:string) => ({start:stamp(start),end:stamp(end)});
const december = {start:'2026-12-16T07:00:00.000Z',end:'2026-12-16T16:00:00.000Z'};
const window = advanceWindow(day,Date.parse(december.start) - 60000);
const machine = (id:string, availability=[december,span('07:00','16:00')]):Resource => ({
  id,kind:'MACHINE',label:id,timezone:'Europe/Paris',availability,version:'1',
});
function estimate(setup:number, unit:number) {
  return estimateDuration({contextKey:'test',routingSetupMinutes:setup,routingUnitMinutes:unit,quantity:25,
    good:0,scrap:0,rework:0,observations:[]});
}
function phase(id:string, number:number, setup:number, unit:number):CentralTask {
  return { id, source:'OPERATION', operationId:id, programmingId:null, ofId:56, ofNumber:'OF-56', orderId:null,
    phase:number, label:id, reference:'F11', revision:'A', view:'machines', quantity:25, internal:false,
    internalPurpose:null, released:0, good:0, scrap:0, rework:0, resourceIds:[id], eligibleResourceIds:[id],
    forecast:null, actual:null, committed:null, commitment:'FORECAST', locked:false, readiness:'READY', blockers:[],
    earliestStart:null, due:null, priority:1, createdAt:december.start, version:'v1', estimate:estimate(setup, unit) };
}
const link = (predecessorId:string,successorId:string,lagMinutes=0) => ({
  predecessorId,successorId,transferQuantity:null,releasedQuantity:0,lagMinutes,routeSequence:true,
});
function route(): ScheduleInput {
  const tasks = [phase('cut',10,2,0.498),phase('mill',20,6,1.2),phase('check',30,2,0.798)];
  return { tasks, resources:tasks.map(t=>machine(t.id)), dependencies:[link('cut','mill'),link('mill','check')],
    from:window.from,advanceFinishBy:window.to,limitToRequestedTasks:true,reserveOperationMargin:true,
    requested:tasks.map(t=>({taskId:t.id,earliestStart:window.from,autoAssign:true})) };
}
function replay(input:ScheduleInput) {
  const result = schedule(input);
  const recomputed = schedule({ ...input,advanceFinishBy:undefined,requested:result.changes.map(c=>({
    taskId:c.taskId,earliestStart:c.after.start,resourceIds:c.resourceIds,autoAssign:false,
  })) });
  expect(recomputed).toEqual(result);
  return result;
}

describe('avancement demandé au plus près de la cible', () => {
  it('place 25 F11 sur trois phases le 26 mars et conserve le calcul habituel de décembre hors avancement', () => {
    const input=route(), before=structuredClone(input);
    expect(schedule({...input,advanceFinishBy:undefined}).forecasts.cut.start).toBe(december.start);
    const result = replay(input);
    expect(result.feasible).toBe(true);
    expect(result.forecasts.cut.start).toBe('2027-03-26T14:33:07.200Z');
    expect(result.forecasts.cut.end).toBe(result.forecasts.mill.start);
    expect(result.forecasts.mill.end).toBe(result.forecasts.check.start);
    expect(result.forecasts.check.end).toBe(stamp('16:00'));
    expect(input).toEqual(before);
  });
  it('garde les engagements, les alias, les fermetures et les temps de transfert', () => {
    const input=route();
    input.resources[2].capacityId = 'common';
    input.resources.push({...machine('alias'),capacityId:'common'});
    input.tasks.push({...phase('other',10,0,1),ofId:57,resourceIds:['alias'],locked:true,commitment:'COMMITTED',
      committed:span('15:00','15:45')});
    input.capacityBookings=[{resourceId:'alias',...span('15:45','16:00')}];
    input.dependencies[1].lagMinutes = 12;
    const result=replay(input);
    expect(result.forecasts.other).toEqual(span('15:00','15:45'));
    expect(result.changes.map(c=>c.taskId)).toEqual(['cut','mill','check']);
    expect(result.forecasts.check.end).toBe(stamp('15:00'));
    expect(Date.parse(result.forecasts.check.start)-Date.parse(result.forecasts.mill.end)).toBe(12*60000);
  });
  it('préfère la fin la plus proche parmi les machines qualifiées sans sacrifier les prérequis', () => {
    const input=route();
    const last=input.tasks[2];
    last.eligibleResourceIds.push('later','denied');
    last.resourceEstimates = {later:estimate(0,2)};
    input.resources.push(machine('later',[span('15:00','16:15')]),{...machine('denied',[span('07:00','17:00')]),qualifiedTaskIds:[]});
    const result=replay(input);
    expect(result.changes[2]).toMatchObject({resourceIds:['later'],after:span('15:15','16:15')});
    last.earliestStart=stamp('15:20');
    const later=replay(input);
    expect(later.changes[2]).toMatchObject({resourceIds:['check'],after:{end:stamp('16:00')}});
  });
  it('respecte l’engagement aval hors sélection, sans déplacer cet autre OF',()=>{
    const input=route();
    input.tasks.push({...phase('other',10,0,1),ofId:57,locked:true,commitment:'COMMITTED',committed:span('15:30','16:00')});
    input.dependencies.push(link('check','other',10));
    const result=replay(input);
    expect(result.forecasts.check.end).toBe(stamp('15:20'));
    expect(result.forecasts.other).toEqual(span('15:30','16:00'));
  });
  it('ne force pas de créneau si les prérequis ou la capacité font défaut',()=>{
    const input=route();
    input.tasks[0].earliestStart=stamp('15:00');
    expect(schedule(input).feasible).toBe(false);
    input.tasks[0].earliestStart=null;
    input.tasks[0].blockers=['Matière à confirmer'];
    expect(schedule(input).feasible).toBe(false);
  });
  it('ne décale pas une réservation de l’OF par une préférence implicite',()=>{
    const input=route();
    input.tasks[0].commitment='COMMITTED';
    input.tasks[0].committed=span('07:00','07:20');
    expect(schedule(input)).toEqual(schedule({...input,advanceFinishBy:undefined}));
  });
  it('ne transforme pas un graphe parallèle en séquence imposée',()=>{
    const input=route();
    input.dependencies=[];
    expect(schedule(input)).toEqual(schedule({...input,advanceFinishBy:undefined}));
  });
});

describe('créneaux disponibles en partant de la fin',()=>{
  it('traverse un arrêt de calendrier mais jamais une réservation dans cet arrêt',()=>{
    const m=machine('a',[span('08:00','11:30'),span('13:30','14:00')]);
    const place=(busy:Interval[])=>capacitySlot([m],new Map([['a',busy]]),Date.parse(stamp('08:00')),60,Date.parse(stamp('16:00')));
    expect(place([])).toEqual(span('11:00','14:00'));
    expect(place([span('12:00','12:30')])).toEqual(span('10:30','11:30'));
    expect(place([span('11:30','13:30')])).toEqual(span('10:30','11:30'));
  });
  it('intègre la cadence réduite sur une partie du créneau et la borne avant fermeture',()=>{
    const m={...machine('a'),staffing:{...span('14:00','15:00'),effectiveRate:0.5}};
    const place=capacitySlot([m],new Map(),Date.parse(stamp('08:00')),60,Date.parse(stamp('15:15')));
    expect(place).toEqual(span('13:45','15:15'));
  });
  it('correspond à un oracle minute indépendant pour 180 configurations de pauses, réservations et effectifs',()=>{
    let seed=105;
    const rand=(n:number)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
    const origin=Date.parse(stamp('07:00'));
    const at=(m:number)=>new Date(origin+m*60000).toISOString();
    const interval=(a:number,b:number)=>({start:at(a),end:at(b)});
    for(let i=0;i<180;i++){
      const m=machine('m',[interval(0,60),interval(70,100),interval(115,170)]);
      m.staffing={...interval(90,160),effectiveRate:[0,0.5,1][rand(3)]};
      const events=Array.from({length:3},()=>{const t=rand(160);return interval(t,t+1+rand(15));});
      const min=rand(50), end=80+rand(91), minutes=1+rand(45);
      let expected: Interval|null=null, remaining=minutes, finish:number|null=null;
      for(let t=end-1;t>=min;t--) {
        const covers=(s:Interval)=>s.start<=at(t)&&at(t)<s.end;
        if (events.some(covers)){remaining=minutes;finish=null;continue;}
        if (!m.availability.some(covers)) continue;
        const rate=covers(m.staffing)?m.staffing.effectiveRate:1;
        if (!rate) continue;
        finish??=t+1;
        if (rate>=remaining){expected=interval(t+1-remaining/rate,finish);break;}
        remaining-=rate;
      }
      expect(capacitySlot([m],new Map([['m',events]]),Date.parse(at(min)),minutes,Date.parse(at(end))),String(i)).toEqual(expected);
    }
  });
});
