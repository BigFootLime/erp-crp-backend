import type { CentralTask, CentralSnapshot, ScheduleResult, Dependency } from '../types/planning-central.types';
import type { ScheduleInput } from './central-scheduler';
import type { MaterialDelays } from './material-delay';
import { dependencyClosure } from './central-dependencies';
import { forecastPlacements } from './forecast-placement';

type PlanningView = Pick<CentralSnapshot, 'tasks' | 'dependencies' | 'resources'>;

/** Reuse the central scheduler and its margins. Do not disturb unrelated
 * bookings, move a started step, or estimate a return from default lead days. */
export function materialDelaySchedule(view: PlanningView, delays: MaterialDelays, now: string): ScheduleInput {
  const byId = new Map(view.tasks.map(task => [task.id, task]));
  const links: Dependency[] = view.dependencies.filter(edge => {
    const next = byId.get(edge.successorId);
    if (!next || next.commitment === 'DONE' || next.commitment === 'STARTED') return false;
    if (next.external) return edge.releasedQuantity < next.quantity;
    return edge.transferQuantity === null || edge.releasedQuantity < edge.transferQuantity ||
      (!!byId.get(edge.predecessorId)?.external && edge.releasedQuantity < next.quantity);
  });
  for (const {id, machiningSeries: pair} of view.tasks) if (pair) {
    const other = 'op:' + (id === 'op:' + pair.leader ? pair.follower : pair.leader);
    links.push({predecessorId: id, successorId: other, transferQuantity: null, releasedQuantity: 0, lagMinutes: 0});
  }
  const moving = dependencyClosure(links, [...delays.keys()], 'downstream');
  const requested: ScheduleInput['requested'] = [];
  const tasks = view.tasks.map(task => {
    if (!moving.has(task.id) || task.commitment === 'DONE') return task;
    const signal = delays.get(task.id);
    // Keep every later commitment as a lower bound. Partial output and scrap
    // are already accounted for in the engine's remaining duration.
    const earliestStart = task.committed && Date.parse(task.committed.start) > Date.parse(now)
      ? task.committed.start : now;
    requested.push({taskId: task.id, earliestStart,
      autoAssign: !task.committed && !task.external && !task.actual?.start && task.source === 'OPERATION'});
    const copy = {...task};
    if (copy.commitment === 'STARTED' && !copy.locked) copy.commitment = 'COMMITTED';
    if (signal && !signal.availableAt) copy.blockers = [...copy.blockers, signal.message];
    if (copy.blockers.length) copy.earliestStart = null;
    else if (signal?.availableAt && (!copy.earliestStart || copy.earliestStart < signal.availableAt))
      copy.earliestStart = signal.availableAt;
    if (copy.external) copy.external = {...copy.external, forecastLeadDays: undefined, plannedReturnAt: undefined};
    return copy;
  });
  const closed = new Set(view.resources.filter(r => r.capacityEnabled === false).map(r => r.id));
  const resources = view.resources.map(r => r.calendarConfigured === false || closed.has(r.id) || closed.has(r.capacityId ?? r.id)
    ? {...r, availability: []} : r);
  return {tasks, dependencies: view.dependencies, resources, from: now, requested,
    reserveOperationMargin: true, limitToRequestedTasks: true};
}

type Impact = NonNullable<CentralTask['materialImpact']>;
/** Decorate the public response only. Never assign a resource, change a
 * commitment/version, or return an old forecast as a fallback for a conflict. */
export function applyMaterialForecast(visible: CentralTask[], input: ScheduleInput, delays: MaterialDelays,
  result: ScheduleResult) {
  const projected = new Set(input.requested.map(item => item.taskId));
  const changes = new Map<string, Pick<CentralTask, 'forecast' | 'forecastResourceIds' | 'materialImpact'>>();
  const groups = new Map<number, {count: number; end: string | null; unknown: boolean}>();
  const explicit = [...delays].flatMap(([id, impact]) => impact ? [id] : []);
  const impacted = dependencyClosure(input.dependencies.filter(edge => projected.has(edge.successorId)), explicit, 'downstream');
  const conflicts = new Map(result.conflicts.filter(c => c.blocking !== false).map(c => [c.taskId, c.message]));
  const placement = new Map(forecastPlacements(input.tasks, result).map(row => [row.id, row]));
  for (const task of input.tasks) {
    if (!projected.has(task.id) || task.ofId === null) continue;
    const row = placement.get(task.id)!;
    const forecast = row.start && row.end && Date.parse(row.end) > Date.parse(row.start)
      ? {start: row.start, end: row.end} : null;
    const moved = !forecast || !task.committed || Date.parse(forecast.start) > Date.parse(task.committed.start);
    const group = groups.get(task.ofId) ?? {count: 0, end: null, unknown: false};
    if (!forecast) group.unknown = true;
    else if (!group.end || forecast.end > group.end) group.end = forecast.end;
    if (moved) group.count++;
    groups.set(task.ofId, group);

    let materialImpact: Impact | undefined = delays.get(task.id) ?? undefined;
    if (!delays.has(task.id) && moved && impacted.has(task.id)) materialImpact = {
      status: 'UPSTREAM', availableAt: null, affected: 0, completion: null,
      message: 'Cette opération dépend du report de la découpe.',
    };
    changes.set(task.id, {forecast, forecastResourceIds: forecast ? row.resources : null, materialImpact});
  }
  for (const task of visible) {
    const change = changes.get(task.id);
    if (!change) continue;
    task.forecast = change.forecast;
    task.forecastResourceIds = change.forecastResourceIds;
    const impact = change.materialImpact;
    if (!impact) continue;
    const group = groups.get(task.ofId!)!;
    task.materialImpact = {...impact, affected: group.count, completion: group.unknown ? null : group.end};
    if (impact.status === 'UNCONFIRMED') task.earliestStart = null;
    const messages = new Set(task.blockers);
    if (impact.status === 'BLOCKED' || impact.status === 'UPSTREAM') messages.add(impact.message);
    const reason = conflicts.get(task.id);
    if (!change.forecast && reason && reason !== impact.message) messages.add(reason);
    task.blockers = [...messages];
  }
}
