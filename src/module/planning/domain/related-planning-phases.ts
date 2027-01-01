import type { CentralTask, ScheduleResult } from '../types/planning-central.types';

/** Some successors fall outside the visible dates. Return only the conflicting
 * successors of the requested OF, never another OF or an unrelated commitment.
 * The scheduler's temporary locks must not conceal a real lock or create one. */
export function relatedPlanningPhases(
  result: ScheduleResult,
  tasks: ReadonlyMap<string, CentralTask>,
  requests: ReadonlySet<string>,
  temporarilyLocked: ReadonlySet<string>,
) {
  const review = new Map<string, CentralTask>();
  for (const conflict of result.conflicts) {
    if (conflict.code !== 'LOCKED_DEPENDENCY' || !conflict.relatedTaskId ||
        !requests.has(conflict.relatedTaskId) || requests.has(conflict.taskId)) continue;
    const source = tasks.get(conflict.relatedTaskId);
    const target = tasks.get(conflict.taskId);
    if (!source?.ofId || target?.ofId !== source.ofId || target.source !== 'OPERATION' ||
        target.readiness !== 'READY' || !target.committed) continue;
    review.set(target.id, temporarilyLocked.has(target.id) ? {...target, locked:false} : target);
    if (review.size === 100) break;
  }
  return [...review.values()];
}
