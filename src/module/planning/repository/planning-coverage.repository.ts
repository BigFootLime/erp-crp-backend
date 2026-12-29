import type { DossierDb } from '../../production/repository/of-dossier.repository';
import { materialWorkflowEnabled } from '../../production/repository/of-dossier.repository';
import { readMaterialCoverageTx } from '../../production/repository/of-material.repository';
import { readMaterialReservationAvailabilityTx } from '../../production/repository/material-reservation-availability.repository';
import type { CentralTask, CoverageSource } from '../types/planning-central.types';
import { emptyPlanningCoverage, projectMaterialCoverage, type PlanningCoverage } from '../domain/planning-material-coverage';

/** Bound to a single readCentralSnapshot call. Never shared across transactions. */
export type SnapshotCoverage = { now: string; byOrder: Map<number, PlanningCoverage> };

async function readOrderCoverage(tx: DossierDb, tasks: CentralTask[], ofId: number, now: string) {
  const material = await readMaterialCoverageTx(tx, ofId);
  const availability = await readMaterialReservationAvailabilityTx(tx, material);
  return projectMaterialCoverage(material, tasks, availability, now);
}

export async function readPlanningCoverageTx(tx: DossierDb, tasks: CentralTask[], now: string, projection?: SnapshotCoverage) {
  const result = emptyPlanningCoverage();
  if (!await materialWorkflowEnabled(tx)) return result;
  result.coverageAvailable = true;
  const sources = new Map<string, CoverageSource>();
  for (const ofId of [...new Set(tasks.flatMap(t => t.ofId === null ? [] : [t.ofId]))]) {
    // Historical or non-operational orders can be absent from the supply pass.
    const existing = projection?.now === now ? projection.byOrder.get(ofId) : undefined;
    const coverage = existing ?? await readOrderCoverage(tx, tasks, ofId, now);
    for (const source of coverage.sources) {
      const previous = sources.get(source.id);
      if (!previous || previous.quantity < source.quantity) sources.set(source.id, source);
    }
    result.demands.push(...coverage.demands);
    result.allocations.push(...coverage.allocations);
  }
  result.sources = [...sources.values()];
  return result;
}
