import { HttpError } from '../../../utils/httpError';
import type { CentralSnapshot, CentralTask, ScheduleResult } from '../types/planning-central.types';
import type { CentralSimulationInput } from '../validators/planning-central.validators';
import { promiseEnd } from './external-schedule';

export type OfAdvance = { ofId: number; token: string; targetDay: string; count: number };
export type AdvanceInput = CentralSimulationInput & { advance: OfAdvance };

export function advanceWindow(targetDay: string, now: number) {
  // The workshop target is a civil day in Paris, even on a change of time.
  const from = Math.ceil((now + 60_000) / 60_000) * 60_000;
  const to = promiseEnd(targetDay, 'Europe/Paris');
  if (Date.parse(to) <= from || Date.parse(to) - from > 367 * 86400000) {
    throw new HttpError(409, 'OF_ADVANCE_HORIZON',
      'La cible doit être à venir et dans les douze prochains mois. Vérifiez la date avec le planificateur.');
  }
  return { from: new Date(from).toISOString(), to };
}

export function advanceTasks(snapshot: CentralSnapshot, advance: OfAdvance) {
  const tasks = snapshot.tasks.filter(task => task.ofId === advance.ofId && task.source === 'OPERATION');
  if (!tasks.length || tasks.length !== advance.count ||
      new Set(tasks.map(task => task.operationId)).size !== advance.count ||
      tasks.some(task => !task.operationId || task.readiness !== 'READY')) {
    throw new HttpError(409, 'OF_ADVANCE_INCOMPLETE', 'Terminez ou revalidez le dossier de cet OF existant.');
  }
  if (tasks.length > 100) throw new HttpError(422, 'OF_ADVANCE_TOO_DENSE',
    'Plus de 100 phases. Reprenez le planning de cet OF avec le planificateur.');
  if (tasks.some(task => task.machiningSeries || task.locked || task.actual ||
      task.commitment === 'DONE' || task.commitment === 'STARTED' || task.good || task.rework || task.scrap ||
      task.external?.packages.some(order => order.departedAt || order.issued || order.returned))) {
    throw new HttpError(409, 'OF_ADVANCE_PROTECTED',
      'Une phase est commencée, partagée, engagée chez le fournisseur ou verrouillée. Examinez cet OF au planning.');
  }
  return tasks.sort((a,b) => (a.phase ?? 0) - (b.phase ?? 0) || a.id.localeCompare(b.id));
}

export function advanceInput(advance: OfAdvance, window: { from: string; to: string }, own: CentralSnapshot): AdvanceInput {
  const tasks = advanceTasks(own, advance);
  return {
    ...window, revision: own.revision, advance, preserveCommitted: true, limitToRequestedTasks: true,
    changes: tasks.map(task => ({
      taskId: task.id, expectedVersion: task.version, earliestStart: window.from,
      autoAssign: !task.external, ...(task.committed ? { rescheduleCommitted: true as const } : {}),
    })),
  };
}

function reason(code: string) {
  if (code === 'NO_CAPACITY') return 'Aucun créneau disponible pour toutes les phases avant la date cible.';
  if (code === 'DURATION_MISSING') return 'Une durée de fabrication reste à renseigner.';
  if (code.startsWith('RESOURCE_') || code.startsWith('WORKSTATION_'))
    return 'Vérifiez les ressources admissibles et leurs calendriers.';
  if (code.startsWith('EXTERNAL_') || code.startsWith('SUPPLIER_')) return 'Le retour du traitement reste à confirmer.';
  if (code === 'PREDECESSOR_UNAVAILABLE' || code === 'PREREQUISITE_MISSING' || code === 'LOCKED_DEPENDENCY')
    return 'Une étape préalable ou un autre engagement empêche cet avancement.';
  return 'Le calcul ne démontre pas la faisabilité de cet avancement. Vérifiez les prérequis au planning.';
}

/** Restrict, never complete, the engine's result. The ordinary simulation
 * and apply paths both use this check. A partial solution is never offered. */
export function assessAdvance(input: AdvanceInput, snapshot: CentralSnapshot, result: ScheduleResult): ScheduleResult {
  const tasks = advanceTasks(snapshot, input.advance);
  const versions = new Map(input.changes.map(c => [c.taskId,c.expectedVersion]));
  if (versions.size !== tasks.length || tasks.some(t => versions.get(t.id) !== t.version) ||
      !input.preserveCommitted || !input.limitToRequestedTasks ||
      input.to !== promiseEnd(input.advance.targetDay, 'Europe/Paris') ||
      result.changes.some(c => !versions.has(c.taskId))) {
    throw new HttpError(409, 'OF_ADVANCE_CHANGED', 'La gamme ou son périmètre a changé. Recalculez la proposition.');
  }
  const rejected = (message: string): ScheduleResult => ({
    feasible: false, changes: [], forecasts: {}, affected: tasks.map(t => t.id),
    conflicts: [{ code: 'OF_ADVANCE_UNAVAILABLE', taskId: tasks[0].id, message }],
  });
  const blocker = result.conflicts.find(c => c.blocking !== false);
  if (!result.feasible || blocker) return rejected(reason(blocker?.code ?? ''));
  const all = new Map(snapshot.tasks.map(t => [t.id,t]));
  if (snapshot.dependencies.some(edge => {
    if (!versions.has(edge.successorId) || versions.has(edge.predecessorId) ||
        (edge.transferQuantity !== null && edge.releasedQuantity >= edge.transferQuantity)) return false;
    const upstream = all.get(edge.predecessorId);
    return !upstream?.committed && !(upstream?.commitment === 'DONE' && upstream.actual?.end);
  })) return rejected('Une étape préalable ne dispose pas encore de créneau confirmé.');
  const moves = new Map(result.changes.map(change => [change.taskId, change.after]));
  if (!moves.size || moves.size !== result.changes.length) return rejected('Aucune opération à avancer.');
  for (const task of tasks) {
    const proposed = result.forecasts[task.id];
    const actual = moves.get(task.id) ?? task.committed;
    if (!proposed || !actual || actual.start !== proposed.start || actual.end !== proposed.end ||
        !(Date.parse(proposed.start) >= Date.parse(input.from) && Date.parse(proposed.end) > Date.parse(proposed.start) &&
          Date.parse(proposed.end) <= Date.parse(input.to))) {
      return rejected('La gamme complète ne peut pas être terminée avant la date cible.');
    }
  }
  // Restrict all public diagnostics to production information.
  const warnings = result.conflicts.length || tasks.some(t => t.procurementWarnings?.length);
  return { ...result, conflicts: warnings ? [{
    taskId: tasks[0].id, code: 'PROCUREMENT_FORECAST', blocking: false,
    message: 'Des approvisionnements restent prévisionnels. Vérifiez la réception et la libération avant le démarrage.',
  }] : [] };
}

export function advanceSlots(tasks: CentralTask[], snapshot: CentralSnapshot, result: ScheduleResult) {
  if (!result.feasible) return [];
  const names = new Map(snapshot.resources.map(resource => [resource.id, resource.label]));
  const moves = new Map(result.changes.map(change => [change.taskId,change.resourceIds]));
  return tasks.map(task => {
    const labels = (ids: string[]) => task.external ? 'Traitement extérieur'
      : ids.map(id => names.get(id) ?? 'Ressource').join(' · ');
    return {
      phase: task.phase ?? null, label: task.label, before: task.committed, after: result.forecasts[task.id],
      beforeResource: task.committed ? labels(task.resourceIds) : null,
      resource: labels(moves.get(task.id) ?? task.resourceIds),
    };
  });
}
