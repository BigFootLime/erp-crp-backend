import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CentralTask } from '../types/planning-central.types';
import { materialDelays, type MaterialSignals } from '../domain/material-delay';
import { readPlanningCoverageTx, type SnapshotCoverage } from './planning-coverage.repository';
import { hydratePlanningSupply } from './planning-supply-state';

const { loadMaterial, loadAvailability } = vi.hoisted(() => ({
  loadMaterial: vi.fn(),
  loadAvailability: vi.fn(),
}));
vi.mock('../../production/repository/of-material.repository', () => ({
  readMaterialCoverageTx: loadMaterial,
  async *readMaterialCoverageByOrderTx(tx: unknown, ids: number[]) {
    for (const id of ids) yield await loadMaterial(tx, id);
  },
}));
vi.mock('../../production/repository/material-reservation-availability.repository', () => ({
  readMaterialReservationAvailabilityTx: loadAvailability,
}));

vi.mock('../../production/repository/of-dossier.repository', () => ({ materialWorkflowEnabled: async () => true }));

const now = '2026-12-15T08:00:00.000Z';
const due = '2027-01-22';
const slot = { start: '2027-01-13T06:30:00.000Z', end: '2027-01-13T07:15:00.000Z' };

async function inspect(executionStatus: string, received = 0, transferred = 0, phaseStatus = 'TODO', projection?: SnapshotCoverage) {
  const task = {
    id: 'op:cut', ofId: 50, operationId: 'cut', phase: 10, source: 'OPERATION', view: 'cutting',
    commitment: phaseStatus === 'DONE' ? 'DONE' : 'COMMITTED', committed: { ...slot }, readiness: 'READY',
    good: 0, scrap: 0, rework: 0, quantity: 3, earliestStart: null, forecast: { ...slot }, version: 'v1',
  } as CentralTask;
  const need = {
    key: 'bar', operationId: 'cut', unit: 'mm', supplyMode: 'PURCHASE', articleId: 'bar', destinationId: null,
    requirements: { ownerClientId: null }, debitRule: { form: 'BAR', unitsPerBlank: 100, kerfPerBlank: 2 },
    required: 306, consumed: 0, reserved: transferred, receivedBlocked: received - transferred,
    blockers: [], reservations: [], selections: [], futureSupplies: [], designation: 'Rond fictif',
    promises: [{ id: 'line', statut: received ? 'PARTIELLEMENT_RECUE' : 'ACCUSE_RECU',
      article_id: 'bar', unite: 'mm', purchase_unit: 'mm', coefficient: 1, assigned: 306,
      ordered_at: now, lead_days: 7, received, transferred, due }],
  };
  loadMaterial.mockResolvedValueOnce({ ofId: 50, executionStatus, version: 'mat1', previousNeeds: [],
    customerCalls: [], operations: [{ id: 'cut', status: phaseStatus }], needs: [need] });
  loadAvailability.mockResolvedValue(new Map([['bar', { usable: transferred, reservations: new Map(), blockers: [] }]]));
  const signals: MaterialSignals = new Map();
  const tx = { query: vi.fn(async () => ({ rows: [] })) };
  await hydratePlanningSupply(tx as never, [task], signals, projection);
  expect(tx.query).toHaveBeenCalledTimes(1);
  expect(task.committed).toEqual(slot);
  expect(task.version).not.toBe('v1');
  return { tx, task, signals, impact: materialDelays([task], signals).get(task.id) };
}

describe('PLA-07 et PLA-19 · lecture des pièces et des engagements conservés', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date(now)); });
  afterEach(() => { vi.useRealTimers(); });

  it('réutilise les quantités d’un instantané, puis relit la matière à la simulation suivante', async () => {
    const projection: SnapshotCoverage = { now, byOrder: new Map() };
    const { task, tx } = await inspect('EN_COURS', 0, 0, 'TODO', projection);
    const first = await readPlanningCoverageTx(tx as never, [task], now, projection);
    expect(first.demands).toHaveLength(1);
    expect(first.demands[0].coverage).toMatchObject({ ofId: 50, sourceRef: 'bar', usableReserved: 0 });
    expect(loadMaterial).toHaveBeenCalledTimes(1);
    expect(loadAvailability).toHaveBeenCalledTimes(1);
    const next: SnapshotCoverage = { now, byOrder: new Map() };
    const { task: second } = await inspect('EN_COURS', 102, 102, 'TODO', next);
    const updated = await readPlanningCoverageTx(tx as never, [second], now, next);
    expect(updated.demands[0].coverage?.usableReserved).toBe(102);
    expect(loadMaterial).toHaveBeenCalledTimes(2);
    expect(loadAvailability).toHaveBeenCalledTimes(2);
  });

  it.each(['TERMINE', 'CLOTURE', 'ANNULE'])('ne propose pas de report sur un OF %s dont une phase reste à faire', async status => {
    const { task, signals } = await inspect(status);
    expect(signals.size).toBe(0);
    expect(loadAvailability).not.toHaveBeenCalled();
    expect(task.procurementWarnings).toBeUndefined();
    expect(task.earliestStart).toBeNull();
  });

  it('ne rouvre pas une découpe terminée sur un OF encore actif', async () => {
    const { task, signals } = await inspect('EN_COURS', 0, 0, 'DONE');
    expect(signals.size).toBe(0);
    expect(task.procurementWarnings).toBeUndefined();
  });

  it('attend un premier groupe complet, sauf si la gamme définit déjà ses conversions', async () => {
    const tasks = [1, 2, 3].map(ofId => ({
      id: 'op:cut-' + ofId, ofId, operationId: 'cut-' + ofId, phase: 10, source: 'OPERATION', view: 'cutting',
      commitment: 'COMMITTED', committed: { ...slot }, readiness: 'READY', good: 0, scrap: 0, rework: 0,
      quantity: 6, earliestStart: null, forecast: { ...slot }, version: 'v1',
    } as CentralTask));
    for (const { ofId, operationId } of tasks) {
      const reserved = ofId === 2 ? 54 : 27;
      const first = {
        key: 'a', operationId, unit: 'mm', supplyMode: 'PURCHASE', articleId: 'a', destinationId: null,
        requirements: { ownerClientId: null }, debitRule: { form: 'BAR', unitsPerBlank: 25, kerfPerBlank: 2, piecesPerBlank: 1 },
        required: 162, consumed: 0, reserved, receivedBlocked: 0,
        blockers: [], reservations: [], selections: [], futureSupplies: [], designation: 'A',
        promises: [{ id: 'line', statut: 'ACCUSE_RECU', article_id: 'a', unite: 'mm', purchase_unit: 'mm',
          coefficient: 1, assigned: 162 - reserved, ordered_at: now, lead_days: 7, received: 0, transferred: 0, due }],
      };
      const second = { ...first, key: 'b', articleId: 'b', required: 261, reserved: 261, promises: [],
        debitRule: { form: 'BAR', unitsPerBlank: 85, kerfPerBlank: 2, piecesPerBlank: 2 } };
      loadMaterial.mockResolvedValueOnce({ ofId, executionStatus: 'PLANIFIE', version: 'v2', previousNeeds: [],
        customerCalls: [], operations: [{ id: operationId, status: 'TODO' }], needs: [first, second] });
      loadAvailability.mockResolvedValueOnce(new Map([
        ['a', { usable: reserved, reservations: new Map(), blockers: [] }],
        ['b', { usable: 261, reservations: new Map(), blockers: [] }],
      ]));
    }
    const signals: MaterialSignals = new Map();
    const tx = { query: vi.fn(async (sql: string, _args: unknown[]) => ({
      rows: sql.includes('conversion_input_qty') ? [{ id: 3 }] : [],
    })) };
    await hydratePlanningSupply(tx as never, tasks, signals);
    const impacts = materialDelays(tasks, signals);
    expect(tasks.map(t => impacts.get(t.id)?.status)).toEqual(['BLOCKED', 'PARTIAL', 'PARTIAL']);
    expect(tasks.every(t => impacts.get(t.id)?.availableAt === due + 'T00:00:00.000Z')).toBe(true);
    expect(tx.query).toHaveBeenCalledTimes(2);
    expect(tx.query.mock.calls[1][1]).toEqual([['cut-1', 'cut-3']]);
  });

  it('attend la libération de la première réception, puis décale seulement le solde', async () => {
    const ordered = await inspect('PLANIFIE');
    expect(ordered.impact?.status).toBe('BLOCKED');
    const held = await inspect('PLANIFIE', 102);
    expect(held.impact).toMatchObject({ status: 'UNCONFIRMED', availableAt: null });
    const first = await inspect('PLANIFIE', 102, 102);
    expect(first.impact).toMatchObject({ status: 'PARTIAL', availableAt: due + 'T00:00:00.000Z' });
    const full = await inspect('PLANIFIE', 306, 306);
    expect(full.signals.size).toBe(0);
    expect(full.impact).toBeUndefined();
  });
});
