import { expect, it } from 'vitest';
import type { CentralTask, ScheduleResult } from '../types/planning-central.types';
import { relatedPlanningPhases } from './related-planning-phases';

it('retrouve la phase suivante hors écran sans rendre modifiable un véritable verrou', () => {
  const op = (id:string, ofId = 1) => ({id,ofId,source:'OPERATION',readiness:'READY',locked:true,
    committed:{start:'2027-01-08T15:00:00Z',end:'2027-01-08T17:00:00Z'}} as CentralTask);
  const items = [op('a'),op('b'),op('c'),op('other',2),op('unrelated')];
  const tasks = new Map(items.map(t=>[t.id,t]));
  const result = {conflicts:['b','b','c','other','unrelated'].map(taskId=>({
    taskId,code:'LOCKED_DEPENDENCY',message:'',relatedTaskId:taskId==='unrelated'?'b':'a',
  }))} as ScheduleResult;
  const phases = relatedPlanningPhases(result,tasks,new Set(['a']),new Set(['b','other','unrelated']));
  expect(phases.map(t=>[t.id,t.locked])).toEqual([['b',false],['c',true]]);
  expect(tasks.get('b')?.locked).toBe(true);
});
