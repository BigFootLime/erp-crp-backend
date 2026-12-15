import {describe, expect, it} from 'vitest';
import type { CentralTask, Resource, Dependency, CapacityBooking } from '../types/planning-central.types';
import {projectMaterialCoverage} from './planning-material-coverage';
import {estimateDuration} from './central-estimation';
import {schedule} from './central-scheduler';
import {collectMaterialDelay, materialDelays, type MaterialSignals} from './material-delay';
import {applyMaterialForecast, materialDelaySchedule} from './material-delay-schedule';

const now = '2026-12-15T08:00:00.000Z';
const day = (date: number, time = '00:00') => '2027-01-' + date + 'T' + time + ':00.000Z';
const span = (date: number, start: string, end: string) => ({start: day(date, start), end: day(date, end)});
function route() {
  const tasks = [10, 20, 30, 40].map((phase, i) => ({
    id: 'op:' + phase, operationId: String(phase), ofId: 74, phase, label: 'Phase ' + phase,
    source: 'OPERATION', view: i ? 'machines' : 'cutting', quantity: 26, good: 0, scrap: 0, rework: 0,
    readiness: 'READY', blockers: [], resourceIds: ['saw'], eligibleResourceIds: ['saw'],
    earliestStart: i ? null : day(22), locked: false, actual: null, version: 'v' + phase,
    commitment: 'COMMITTED', committed: span(13, '07:00', '08:00'),
    forecast: {start: '2026-12-21T06:30:00Z', end: '2026-12-21T07:30:00Z'},
    estimate: {remainingMinutes: 25}, createdAt: now, priority: 1,
  } as unknown as CentralTask));
  const dependencies: Dependency[] = tasks.slice(1).map((child, i) => ({
    predecessorId: tasks[i].id, successorId: child.id, transferQuantity: null, releasedQuantity: 0, lagMinutes: 0,
  }));
  const resources: Resource[] = [
    {id: 'saw', kind: 'POSTE', capacityId: 'line', timezone: 'Europe/Paris', label: 'Scie', version: '1',
      availability: [span(13, '06:30', '17:00'), span(22, '06:30', '17:00'), span(25, '06:30', '17:00')]},
    {id: 'line', kind: 'MACHINE', timezone: 'Europe/Paris', label: 'Ligne', version: '1', availability: []},
  ];
  return {tasks, dependencies, resources};
}

type Material = Parameters<typeof projectMaterialCoverage>[0];
function evidence(view: ReturnType<typeof route>, options: {status?: string; due?: string; consumed?: number;
  usable?: number; held?: number; assigned?: number; article?: string; key?: string; early?: number} = {}, signals: MaterialSignals = new Map()) {
  const {status = 'ACCUSE_RECU', due = '2027-01-22', consumed = 0, usable = 0,
    held = 0, assigned = 306, article = 'bar', key = 'need'} = options;
  const material = {ofId: 74, version: 'v', previousNeeds: [], customerCalls: [], needs: [{
    key, operationId: '10', unit: 'mm', supplyMode: 'PURCHASE', articleId: 'bar', destinationId: null,
    requirements: {ownerClientId: null}, debitRule: {unitsPerBlank: 100, kerfPerBlank: 2},
    required: 306, consumed, reserved: usable + held, blockers: [], reservations: [], selections: [], futureSupplies: [],
    promises: [{id: key, statut: status, article_id: article, unite: 'mm', purchase_unit: 'barre', coefficient: 3000,
      assigned, received: 0, transferred: 0, due}, ...(options.early ? [{
        id: 'early', statut: status, article_id: article, unite: 'mm', purchase_unit: 'mm', coefficient: 1,
        assigned: options.early, received: 0, transferred: 0, due: '2027-01-12',
      }] : [])],
  }]} as unknown as Material;
  const availability = new Map([[key, {usable, reservations: new Map(), blockers: []}]]);
  const projection = projectMaterialCoverage(material, view.tasks, availability, now);
  collectMaterialDelay(signals, material.needs[0], projection.demands[0].coverage!, projection, now);
  return signals;
}

function simulate(view: ReturnType<typeof route>, signals: MaterialSignals, bookings: CapacityBooking[] = []) {
  const delays = materialDelays(view.tasks, signals);
  const input = materialDelaySchedule(view, delays, now);
  input.capacityBookings = bookings;
  const result = schedule(input);
  applyMaterialForecast(view.tasks, input, delays, result);
  return view.tasks;
}

describe('PLA-07 et PLA-19 · report de matière en lecture du planning', () => {
  it('conserve le 13 et recalcule les quatre phases à partir du 22, ouverture et marge comprises', () => {
    const view = route(), before = structuredClone(view.tasks);
    const tasks = simulate(view, evidence(view));
    expect(tasks.map(t => t.forecast?.start)).toEqual(['06:30', '07:00', '07:30', '08:00'].map(t => day(22, t)));
    expect(tasks[0].materialImpact).toMatchObject({status: 'BLOCKED', affected: 4, completion: day(22, '08:30')});
    expect(tasks[0].blockers[0]).toContain('Découpe bloquée');
    expect(tasks.slice(1).every(t => t.materialImpact?.status === 'UPSTREAM')).toBe(true);
    for (const [i, task] of tasks.entries()) {
      expect(task.committed).toEqual(before[i].committed);
      expect(task.version).toBe(before[i].version);
      expect(task.resourceIds).toEqual(before[i].resourceIds);
      expect(task.readiness).toBe('READY');
    }
  });
  it('respecte une occupation masquée sur une machine liée, la fermeture puis la reprise du lundi', () => {
    const view = route();
    const tasks = simulate(view, evidence(view), [{resourceId: 'line', ...span(22, '06:00', '17:00')}]);
    expect(tasks[0].forecast).toEqual(span(25, '06:30', '07:00'));
  });
  it('ne donne aucune date au poste fermé ou à ses successeurs', () => {
    const view = route();
    view.resources[1].capacityEnabled = false;
    const tasks = simulate(view, evidence(view));
    expect(tasks.every(t => !t.forecast && !t.forecastResourceIds)).toBe(true);
    expect(tasks[0].materialImpact?.completion).toBeNull();
  });
  it.each(['BROUILLON', 'VALIDEE', 'ENVOYEE', 'ANNULEE'])('ne promet pas de fin avec un achat %s', status => {
    const view = route();
    const tasks = simulate(view, evidence(view, {status}));
    expect(tasks[0].materialImpact?.status).toBe('UNCONFIRMED');
    expect(tasks.every(t => t.forecast === null)).toBe(true);
  });
  it('ne substitue pas le délai catalogue du 21 décembre à une commande envoyée pour le 22 janvier sans accusé', () => {
    const view = route();
    view.tasks[0].earliestStart = '2026-12-21T00:00:00.000Z';
    const [cut] = simulate(view, evidence(view, {status: 'ENVOYEE'}));
    expect(cut.materialImpact).toMatchObject({status: 'UNCONFIRMED', availableAt: null});
    expect(cut.forecast).toBeNull();
  });
  it.each([{assigned: 102}, {held: 102}, {article: 'wrong'}, {due: '2026-12-01'}])('ne complète pas une preuve insuffisante %o', facts => {
    const view = route();
    const tasks = simulate(view, evidence(view, facts));
    expect(tasks[0].materialImpact?.availableAt).toBeNull();
    expect(tasks.at(-1)?.forecast).toBeNull();
  });
  it('prend la dernière promesse nécessaire sans confondre un solde et une impossibilité totale', () => {
    const view = route();
    const first = evidence(view, {usable: 102});
    const signals = evidence(view, {key: 'other', due: '2027-01-25', usable: 102}, first);
    const [cut] = simulate(view, signals);
    expect(cut.materialImpact).toMatchObject({status: 'PARTIAL', availableAt: day(25)});
    expect(cut.blockers).toEqual([]);
    expect(cut.forecast?.start).toBe(day(25, '06:30'));
  });
  it.each([[102, 'PARTIAL'], [101, 'BLOCKED']] as const)('vérifie la possibilité d’un premier brut avec %i mm annoncés avant le 13', (early, expected) => {
    const view = route();
    const [cut] = simulate(view, evidence(view, {early, assigned: 306 - early}));
    expect(cut.materialImpact).toMatchObject({status: expected, availableAt: day(22)});
    expect(cut.forecast?.start).toBe(day(22, '06:30'));
  });
  it('une réserve libérée et le débit déjà consommé couvrent le besoin sans attendre un achat', () => {
    const view = route();
    expect(materialDelays(view.tasks, evidence(view, {consumed: 102, usable: 204})).size).toBe(0);
  });
  it('ne retarde pas une tranche aval déjà transférée', () => {
    const view = route();
    Object.assign(view.dependencies[0], {transferQuantity: 3, releasedQuantity: 3});
    const before = structuredClone(view.tasks.slice(1));
    expect(simulate(view, evidence(view)).slice(1)).toEqual(before);
  });
  it('conserve le réel et le verrou sans inventer de fin après un blocage', () => {
    const view = route();
    view.tasks[1].locked = true;
    const tasks = simulate(view, evidence(view));
    expect(tasks[0].forecast?.start).toBe(day(22, '06:30'));
    expect(tasks.slice(1).every(t => !t.forecast)).toBe(true);
    expect(tasks[1].committed).toEqual(span(13, '07:00', '08:00'));
  });
  it('garde la durée restante du moteur après rebuts et reprises, sans modifier le début réel', () => {
    const view = route(), cut = view.tasks[0];
    const actual = {start: '2026-12-14T06:30:00.000Z'};
    Object.assign(cut, {commitment: 'STARTED', good: 20, scrap: 2, rework: 1, actual});
    cut.estimate = estimateDuration({contextKey: 'saw', routingSetupMinutes: 0, routingUnitMinutes: 5,
      quantity: cut.quantity, good: cut.good, scrap: cut.scrap, rework: cut.rework, observations: []});
    simulate(view, evidence(view));
    expect(cut.actual).toEqual(actual);
    expect(cut.commitment).toBe('STARTED');
    expect(cut.forecast).toEqual(span(22, '06:30', '07:00'));
    cut.good = 24;
    cut.rework = 0;
    expect(materialDelays(view.tasks, evidence(view)).size).toBe(0);
  });
  it('après validation du décalage, écarte la prévision périmée sans avancer la réservation', () => {
    const view = route();
    for (const [i, task] of view.tasks.entries()) task.committed = span(25, ['07:00', '07:30', '08:00', '08:30'][i], ['07:30', '08:00', '08:30', '09:00'][i]);
    const tasks = simulate(view, evidence(view));
    expect(tasks.every(t => t.forecast?.start === t.committed?.start && !t.materialImpact && !t.blockers.length)).toBe(true);
  });
});
