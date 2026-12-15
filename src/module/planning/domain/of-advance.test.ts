import { describe, expect, it } from 'vitest';
import { estimateDuration } from './central-estimation';
import { schedule } from './central-scheduler';
import type { CentralTask, CentralSnapshot, ScheduleResult } from '../types/planning-central.types';
import { advanceInput, advanceSlots, advanceTasks, advanceWindow, assessAdvance } from './of-advance';

const day = '2027-03-26';
const earlier = '2027-03-24T07:00:00.000Z';
const late = { start: '2027-03-31T06:00:00.000Z', end: '2027-03-31T06:30:00.000Z' };
const occupied = { start: earlier, end: '2027-03-24T07:30:00.000Z' };
const target = { ofId: 56, targetDay: day, token: 'a'.repeat(64), count: 2 };
function phase(id: string, patch: Partial<CentralTask> = {}): CentralTask {
  return { id, source: 'OPERATION', operationId: id, programmingId: null, ofId: 56, ofNumber: 'OF-56', orderId: null,
    phase: 10, label: 'Couper', reference: 'F11', revision: 'A', view: 'cutting', quantity: 25, internal: false,
    internalPurpose: null, released: 0, good: 0, scrap: 0, rework: 0, resourceIds: ['machine:1'], eligibleResourceIds: ['machine:1'],
    forecast: null, actual: null, committed: late, commitment: 'COMMITTED', locked: false, readiness: 'READY', blockers: [],
    earliestStart: null, due: null, priority: 1, createdAt: earlier, version: 'v1',
    estimate: estimateDuration({ contextKey: id, routingSetupMinutes: 0, routingUnitMinutes: 1,
      quantity: 25, good: 0, scrap: 0, rework: 0, observations: [] }), ...patch };
}
function context() {
  const snapshot: CentralSnapshot = {
    apiVersion: 2, generatedAt: earlier, stale: false, total: 3, nextCursor: null, revision: '12', activation: 'COMMIT',
    sources: [], demands: [], allocations: [], coverageAvailable: false,
    resources: [{ id: 'machine:1', kind: 'MACHINE', label: 'M1', timezone: 'Europe/Paris', version: 'v1',
      availability: [{ start: earlier, end: '2027-03-24T10:00:00.000Z' }] }],
    tasks: [phase('first'), phase('second', { phase: 20, label: 'Usiner', committed: null, commitment: 'FORECAST' }),
      phase('untouched',{ ofId: 57, ofNumber: 'OF-57', committed: occupied })],
    dependencies: [{ predecessorId: 'first', successorId: 'second', transferQuantity: null, releasedQuantity: 0, lagMinutes: 0 }],
  };
  const input = advanceInput(target, advanceWindow(day, Date.parse(earlier)-60_000), snapshot);
  function run() {
    return schedule({ ...snapshot, from: input.from, requested: input.changes, limitToRequestedTasks: input.limitToRequestedTasks,
      reserveOperationMargin: true });
  }
  return { snapshot, input, run };
}

describe('avancement sur capacité finie', () => {
  it('avance les deux phases de 56 sans toucher au créneau de 57, avec les marges de production', () => {
    const {snapshot, input, run} = context();
    const before = JSON.stringify(snapshot);
    expect(input).toMatchObject({ preserveCommitted: true, limitToRequestedTasks: true,
      changes: [{ taskId: 'first', rescheduleCommitted: true }, { taskId: 'second' }] });
    const result = assessAdvance(input, snapshot, run());
    expect(result.feasible).toBe(true);
    expect(result.changes.map(c => c.taskId)).toEqual(['first', 'second']);
    expect(advanceSlots(advanceTasks(snapshot, target), snapshot, result)).toMatchObject([
      { phase: 10, resource: 'M1', before: late, after: { start: occupied.end, end: '2027-03-24T08:00:00.000Z' } },
      { phase: 20, before: null, after: { start: '2027-03-24T08:00:00.000Z', end: '2027-03-24T08:30:00.000Z' } },
    ]);
    expect(JSON.stringify(snapshot)).toBe(before);
  });
  it('ne propose aucun créneau partiel quand une seule phase rentre', () => {
    const {snapshot, input, run} = context();
    snapshot.resources[0].availability[0].end = '2027-03-24T08:00:01.000Z';
    const raw = run();
    expect(raw.changes).toHaveLength(1);
    const result = assessAdvance(input, snapshot, raw);
    expect(result).toMatchObject({ feasible: false, changes: [], forecasts: {} });
    expect(result.conflicts[0].message).toContain('Aucun créneau');
    expect(advanceSlots(snapshot.tasks,snapshot,result)).toEqual([]);
  });
  it.each([{ locked: true }, { readiness: 'DRAFT' as const }, { commitment: 'STARTED' as const }, { good: 1 }])(
    'écarte le dossier protégé %j', constraint => {
      const { snapshot } = context();
      Object.assign(snapshot.tasks[0], constraint);
      expect(() => advanceTasks(snapshot, target)).toThrow();
    });
  it('refuse la phase absente, la version périmée ou la sortie du périmètre', () => {
    const {snapshot, input, run} = context();
    const result = run();
    expect(() => advanceTasks(snapshot, { ...target, count: 3 })).toThrow();
    const extra = { ...result, changes: [...result.changes, { ...result.changes[0], taskId: 'untouched' }] };
    expect(() => assessAdvance(input,snapshot,extra)).toThrow();
    snapshot.tasks[0].version = 'v2';
    expect(() => assessAdvance(input,snapshot,result)).toThrow();
  });
  it('rejette un dépassement de fin, y compris si le retour du prestataire excède la fenêtre', () => {
    const {snapshot,input,run} = context();
    const result: ScheduleResult = run();
    const tooLate = { ...result.forecasts.second, end: '2027-03-26T23:00:00.001Z' };
    result.forecasts.second = result.changes[1].after = tooLate;
    expect(assessAdvance(input,snapshot,result).feasible).toBe(false);
  });
  it('refuse une prévision amont non engagée comme preuve de disponibilité', () => {
    const {snapshot,input,run} = context();
    const result = run();
    snapshot.tasks[2].committed = null;
    snapshot.dependencies.push({ predecessorId: 'untouched', successorId: 'first', releasedQuantity: 0,
      transferQuantity: null, lagMinutes: 0 });
    expect(assessAdvance(input,snapshot,result).feasible).toBe(false);
  });
  it('borne la cible au jour civil de Paris y compris le changement d’heure', () => {
    const t = Date.parse(earlier);
    expect(advanceWindow(day,t).to).toBe('2027-03-26T23:00:00.000Z');
    expect(advanceWindow('2027-03-28',t).to).toBe('2027-03-28T22:00:00.000Z');
    expect(() => advanceWindow('2027-03-20',t)).toThrow();
  });
});
