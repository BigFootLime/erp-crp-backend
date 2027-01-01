import { scheduleMachiningSeries } from "./machining-series-schedule";
import type { CapacityBooking, CentralTask, Dependency, Interval, Resource, ScheduleResult } from "../types/planning-central.types";
import {externalCompletion,projectableExternalOrders,provisionalServiceReturn} from './external-schedule';
import { dependencyClosure, dependencyIndex } from './central-dependencies';
const ms = (v: string) => Date.parse(v);
const iso = (v: number) => new Date(v).toISOString();
const pendingDownstreamCodes = new Set([
  "EXTERNAL_RETURN_UNAVAILABLE", "PREDECESSOR_UNAVAILABLE", "PREREQUISITE_MISSING",
  "DURATION_MISSING", "RESOURCE_MISSING", "NO_CAPACITY",
]);
export const OPERATION_CAPACITY_MARGIN = 0.20;

export function operationCapacityMinutes(task: CentralTask, estimate: NonNullable<CentralTask["estimate"]>, margin = OPERATION_CAPACITY_MARGIN) {
  if (task.source !== "OPERATION" || task.external) return estimate.remainingMinutes;
  const extra = task.cuttingSurplusPieces ? task.cuttingSurplusPieces * estimate.unitMinutes : 0;
  return Math.max(estimate.remainingMinutes * (1 + margin),
    estimate.remainingMinutes + extra, task.cuttingCapacityFloorMinutes ?? 0);
}

function intersects(a: Interval, b: Interval) { return ms(a.start) < ms(b.end) && ms(b.start) < ms(a.end); }
type NumericInterval = { start: number; end: number };
function normalized(intervals: NumericInterval[]): NumericInterval[] {
  const result: NumericInterval[] = [];
  for (const interval of intervals.filter(w => w.end > w.start).sort((a,b) => a.start-b.start || a.end-b.end)) {
    const last = result[result.length-1];
    if (last && interval.start <= last.end) last.end = Math.max(last.end,interval.end);
    else result.push({...interval});
  }
  return result;
}
const calendarCache = new WeakMap<Interval[], NumericInterval[]>();
function calendarWindows(resource: Resource) {
  let result = calendarCache.get(resource.availability);
  if (!result) {
    result = normalized(resource.availability.map(i => ({start:ms(i.start),end:ms(i.end)})));
    calendarCache.set(resource.availability,result);
  }
  return result;
}
export function committedCapacityMinutes(resource: Resource, interval: Interval, at: string) {
  const from = Math.max(ms(interval.start), ms(at));
  const to = ms(interval.end);
  return calendarWindows(resource).reduce((sum, window) =>
    sum + Math.max(0, Math.min(to, window.end) - Math.max(from, window.start)), 0) / 60000;
}

/** Sweep shared opening intervals and reservations once; closed shifts may be bridged, reservations may not. */
export function capacitySlot(resources: Resource[], occupied: Map<string, Interval[]>, earliest: number, minutes: number, finishBy?: number): Interval | null {
  if (!resources.length || resources.some(resource => resource.capacityEnabled === false) || minutes <= 0 || !Number.isFinite(minutes) || !Number.isFinite(earliest)) return null;
  let windows = calendarWindows(resources[0]);
  for (const r of resources.slice(1)) {
    const other = calendarWindows(r), shared: NumericInterval[] = [];
    let a = 0, b = 0;
    while (a < windows.length && b < other.length) {
      const start = Math.max(windows[a].start,other[b].start), end = Math.min(windows[a].end,other[b].end);
      if (end > start) shared.push({start,end});
      if (windows[a].end < other[b].end) a++; else b++;
    }
    windows = shared;
  }
  const blocked = normalized([...new Set(resources.map(r => r.capacityId ?? r.id))]
    .flatMap(id => occupied.get(id) ?? []).map(i => ({start:ms(i.start),end:ms(i.end)})).filter(i => i.end > earliest));
  const free: NumericInterval[] = [];
  let blockIndex = 0;
  for (const window of windows) {
    let start = Math.max(window.start,earliest);
    if (window.end <= start) continue;
    while (blockIndex < blocked.length && blocked[blockIndex].end <= start) blockIndex++;
    for (let i = blockIndex; i < blocked.length && blocked[i].start < window.end; i++) {
      if (blocked[i].start > start) free.push({start,end:blocked[i].start});
      start = Math.max(start,blocked[i].end);
      if (start >= window.end) break;
    }
    if (start < window.end) free.push({start,end:window.end});
  }
  const staffing = resources.flatMap(resource => resource.staffing ?? [])
    .map(crew => ({ start: ms(crew.start), end: ms(crew.end), rate: crew.effectiveRate }));
  const working = staffing.length ? free.flatMap(window => {
    const boundaries = [window.start, window.end, ...staffing.flatMap(crew => [crew.start, crew.end])
      .filter(time => time > window.start && time < window.end)].sort((a,b) => a-b);
    return boundaries.slice(1).map((end,i) => {
      const start = boundaries[i];
      const rate = staffing.reduce((lowest, crew) => start >= crew.start && start < crew.end ? Math.min(lowest,crew.rate) : lowest, 1);
      return { start, end, rate };
    }).filter(window => window.end > window.start && window.rate > 0);
  }) : free.map(window => ({ ...window, rate: 1 }));
  if (finishBy !== undefined) {
    // Fit backwards on the very same effective shifts. Re-run the ordinary
    // sweep at that lower bound so fractional rates replay down to the ms.
    const start = latestCapacityStart(working, blocked, minutes, finishBy);
    if (start === null || start < earliest) return null;
    earliest = start;
  }
  let remaining = minutes * 60000, first: number | null = null, lastEnd = earliest, barrier = 0;
  for (const window of working) {
    if (window.end <= earliest) continue;
    const start = Math.max(earliest, window.start);
    while (barrier < blocked.length && blocked[barrier].end <= lastEnd) barrier++;
    if (blocked[barrier]?.start < start && blocked[barrier].end > lastEnd) { first = null; remaining = minutes * 60000; }
    if (first === null) first = start;
    const used = Math.min(remaining,(window.end-start)*window.rate);
    remaining -= used;
    // Decimal routing minutes can leave 2e-10 ms at an exact shift end.
    // Never roll this representational error into a later shift.
    if (remaining <= capacityEpsilon(minutes)) {
      const end = iso(start+used/window.rate);
      return finishBy !== undefined && ms(end) > finishBy ? null : { start:iso(first), end };
    }
    lastEnd = window.end;
  }
  return null;
}
const capacityEpsilon = (minutes: number) => Math.min(1e-6, 8 * Number.EPSILON * minutes * 60000);
function latestCapacityStart(working: Array<NumericInterval & { rate: number }>, blocked: NumericInterval[],
  minutes: number, finishBy: number): number | null {
  if (!Number.isFinite(finishBy)) return null;
  let remaining = minutes * 60000, nextStart = finishBy, barrier = blocked.length - 1;
  for (let i = working.length - 1; i >= 0; i--) {
    const { start, end, rate } = working[i];
    const until = Math.min(end, finishBy);
    if (until <= start) continue;
    while (barrier >= 0 && blocked[barrier].start >= nextStart) barrier--;
    // An intervening reservation breaks continuity even inside a closed shift.
    if (blocked[barrier]?.end > until) remaining = minutes * 60000;
    const available = (until - start) * rate;
    if (remaining <= available + capacityEpsilon(minutes)) {
      return Math.max(start, until - Math.ceil((remaining - capacityEpsilon(minutes)) / rate));
    }
    remaining -= available;
    nextStart = start;
  }
  return null;
}
function* operationsByCustomer(ready: CentralTask[], pressure: (task: CentralTask) => number, flexibleDates: boolean) {
  for (let first = 0; first < ready.length;) {
    let end = first + 1;
    while (end < ready.length && ready[end].priority === ready[first].priority) {
      const current = ready[end];
      const mayShareCapacity = flexibleDates && current.view === "machines" && ready[first].view === "machines";
      if (!mayShareCapacity && current.due !== ready[first].due) break;
      if (flexibleDates && current.view !== ready[first].view) break;
      end++;
    }
    const queues = new Map<string, { tasks: CentralTask[]; cursor: number }>();
    for (const task of ready.slice(first,end)) {
      const customer = task.view === "machines" ? task.clientId ?? "" : "";
      const queue = queues.get(customer) ?? { tasks: [], cursor: 0 };
      queue.tasks.push(task);
      queues.set(customer,queue);
    }
    while (queues.size) {
      let chosen: string | undefined;
      let best = Infinity;
      for (const [customer, queue] of queues) {
        const value = pressure(queue.tasks[queue.cursor]);
        if (value < best || (value === best && chosen !== undefined &&
            queue.tasks[queue.cursor].createdAt < queues.get(chosen)!.tasks[queues.get(chosen)!.cursor].createdAt)) {
          chosen = customer;
          best = value;
        }
      }
      const queue = queues.get(chosen!)!;
      const task = queue.tasks[queue.cursor++];
      if (queue.cursor === queue.tasks.length) queues.delete(chosen!);
      yield task;
    }
    first = end;
  }
}

export type ScheduleInput = {
  tasks: CentralTask[]; resources: Resource[]; dependencies: Dependency[]; from: string;
  requested: Array<{ taskId: string; earliestStart: string; resourceIds?: string[]; autoAssign?: boolean }>;
  signal?: AbortSignal;
  reserveOperationMargin?: boolean;
  limitToRequestedTasks?: boolean;
  manualPlacement?: boolean;
  capacityBookings?: CapacityBooking[];
  /** Internal OF advance only. Ordinary scheduling remains earliest-first. */
  advanceFinishBy?: string;
};

export function schedule(input: ScheduleInput): ScheduleResult {
  return scheduleMachiningSeries(input, scheduleIndependent);
}

function scheduleIndependent(input: ScheduleInput): ScheduleResult {
  const baseline = scheduleByPriority(input, false);
  if (!baseline.feasible) return baseline;
  const affected = new Set(baseline.affected);
  const candidates = input.tasks.filter(task => affected.has(task.id) && task.view === "machines" &&
    task.clientId && !task.locked && task.commitment !== "DONE" && task.commitment !== "STARTED");
  if (!candidates.some(task => task.clientDependencyTargetPct != null) ||
      new Set(candidates.map(task => task.clientId)).size < 2 ||
      new Set(candidates.map(task => task.due)).size < 2) return baseline;

  // Prefer spreading machine hours only if all operations still fit, including downstream commitments.
  const balanced = scheduleByPriority(input, true);
  if (!balanced.feasible) return baseline;
  const existingConflicts = new Set(baseline.conflicts.map(c => JSON.stringify([c.taskId, c.code, c.relatedTaskId])));
  if (balanced.conflicts.some(c => !existingConflicts.has(JSON.stringify([c.taskId, c.code, c.relatedTaskId])))) return baseline;
  for (const task of input.tasks) {
    const before = baseline.forecasts[task.id];
    if (!before) continue;
    const after = balanced.forecasts[task.id];
    if (!after || (task.due && ms(after.end) > Math.max(ms(before.end), ms(task.due)))) return baseline;
  }
  return balanced;
}

function scheduleByPriority(input: ScheduleInput, flexibleDates: boolean): ScheduleResult {
  const margin = input.reserveOperationMargin ? OPERATION_CAPACITY_MARGIN : 0;
  const result: ScheduleResult = { changes: [], forecasts: {}, conflicts: [], feasible: false, affected: [] };
  const byId = new Map(input.tasks.map(t => [t.id, t]));
  const resourceMap = new Map(input.resources.map(r => [r.id, r]));
  // Les postes rattachés utilisent la même capacité physique que leur machine.
  const enabled = (r: Resource) => r.capacityEnabled !== false &&
    (!r.capacityId || resourceMap.get(r.capacityId)?.capacityEnabled !== false);
  const requests = new Map(input.requested.map(r => [r.taskId, r]));
  const isManualRoute = (edge: Dependency) => {
    if (!input.manualPlacement || !edge.routeSequence) return false;
    const predecessor = byId.get(edge.predecessorId);
    const successor = byId.get(edge.successorId);
    return predecessor?.source === "OPERATION" && successor?.source === "OPERATION" &&
      predecessor.ofId !== null && predecessor.ofId === successor.ofId && !predecessor.external && !successor.external;
  };
  const hasPlacement = (id: string) => {
    const task = byId.get(id);
    return requests.has(id) || Boolean(task?.committed || task?.actual?.start || task?.actual?.end);
  };
  const dependencies = input.manualPlacement ? (() => {
    // Keep the relative order of placed phases across gaps in a partially planned route.
    const routeParents = new Map(input.dependencies.filter(isManualRoute).map(edge => [edge.successorId, edge]));
    return input.dependencies.flatMap(edge => {
      if (!isManualRoute(edge)) return [edge];
      if (!hasPlacement(edge.successorId)) return [];
      const visited = new Set([edge.successorId]);
      let predecessorId = edge.predecessorId;
      while (!hasPlacement(predecessorId)) {
        const upstream = routeParents.get(predecessorId);
        if (!upstream || visited.has(predecessorId)) return [];
        visited.add(predecessorId);
        predecessorId = upstream.predecessorId;
      }
      return [{ ...edge, predecessorId }];
    });
  })() : input.dependencies;
  const { incoming, outgoing } = dependencyIndex(dependencies);
  const affected = input.limitToRequestedTasks ? new Set(requests.keys())
    : dependencyClosure(input.dependencies,[...requests.keys()],'downstream');
  result.affected = [...affected].sort();
  const occupied = new Map<string, Interval[]>();
  const loadByCustomer = new Map<string,number>();
  let totalMachineMinutes = 0;
  const countMachineLoad = (task: CentralTask, ids: string[], slot: Interval) => {
    const machines = [...new Set(ids.map(id => resourceMap.get(id)?.capacityId ?? id))]
      .flatMap(id => resourceMap.get(id)?.kind === "MACHINE" ? [resourceMap.get(id)!] : []);
    const minutes = machines.reduce((sum,resource) => sum + committedCapacityMinutes(resource,slot,input.from),0);
    totalMachineMinutes += minutes;
    if (task.clientId && minutes > 0) loadByCustomer.set(task.clientId,(loadByCustomer.get(task.clientId) ?? 0)+minutes);
  };
  const pressure = (task: CentralTask) => {
    if (task.view !== "machines" || !task.clientId || task.clientDependencyTargetPct == null) return 0;
    const observed = totalMachineMinutes > 0
      ? 100 * (loadByCustomer.get(task.clientId) ?? 0) / totalMachineMinutes
      : task.clientDependencyCurrentPct ?? task.clientDependencyTargetPct;
    return observed - task.clientDependencyTargetPct;
  };
  const reserve = (ids: string[], interval: Interval) => new Set(ids.map(id => resourceMap.get(id)?.capacityId ?? id))
    .forEach(id => { if (!occupied.has(id)) occupied.set(id,[]); occupied.get(id)!.push(interval); });
  for (const { resourceId, start, end } of input.capacityBookings ?? []) {
    reserve([resourceId], { start, end });
  }
  for (const t of input.tasks) {
    const fixed = !affected.has(t.id) || t.locked || t.commitment === "STARTED" || t.commitment === "DONE";
    if (fixed && t.committed) {
      result.forecasts[t.id] = t.committed;
      if (!t.external) { reserve(t.resourceIds,t.committed); countMachineLoad(t,t.resourceIds,t.committed); }
    }
  }
  const conflicted = new Set<string>();
  const align = input.advanceFinishBy && input.limitToRequestedTasks && !input.manualPlacement &&
    input.requested.every(request => request.autoAssign && !byId.get(request.taskId)?.committed);
  const steps: AdvanceStep[] = [];
  const conflict = (taskId: string, code: string, message: string, relatedTaskId?: string) => {
    const task = byId.get(taskId);
    // A future step without any commitment may await preparation. Its unavailable
    // date still blocks successors; it must not veto ready upstream commitments.
    const pendingDownstream = pendingDownstreamCodes.has(code) && !requests.has(taskId) &&
      task?.commitment === "FORECAST" && !task.committed && !task.actual && !task.locked &&
      task.good === 0 && task.scrap === 0 && task.rework === 0 && task.released === 0 &&
      !task.external?.packages.some(p => p.departedAt || p.issued > 0 || p.returned > 0);
    conflicted.add(taskId);
    result.conflicts.push({ taskId, code, message, ...(relatedTaskId ? { relatedTaskId } : {}),
      ...(pendingDownstream ? { blocking: false } : {}) });
  };
  const predecessorDate = (parent: CentralTask | undefined) => {
    if (!parent) return null;
    if (parent.external) {
      if (affected.has(parent.id)) return result.forecasts[parent.id];
      const projected=externalCompletion(projectableExternalOrders(parent.external),parent.quantity,parent.committed?.start??input.from,input.resources,input.from,
        parent.external.preparations,parent.external.preparationIssues);
      return projected.fullReadyAt ? {start:parent.actual?.start??parent.committed?.start??input.from,end:projected.fullReadyAt} : null;
    }
    return parent.commitment==='DONE'&&parent.actual?.end ? {start:parent.actual.end,end:parent.actual.end} : result.forecasts[parent.id]??parent.forecast??parent.committed;
  };
  const pending = new Set(affected);
  const compare = (a: CentralTask, b: CentralTask) => b.priority - a.priority ||
    (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  for (const id of [...pending]) if (!byId.has(id)) { conflict(id, "NOT_FOUND", "Opération introuvable."); pending.delete(id); }
  const waiting = new Map([...pending].map(id => [id,(incoming.get(id) ?? []).filter(d => pending.has(d.predecessorId)).length]));
  let readyIds = [...pending].filter(id => waiting.get(id) === 0);
  while (pending.size) {
    if (input.signal?.aborted) throw new Error("SIMULATION_CANCELLED");
    const ready = readyIds.map(id => byId.get(id)!).sort(compare);
    readyIds = [];
    if (!ready.length) { for (const id of pending) conflict(id, "DEPENDENCY_CYCLE", "Les dépendances forment un cycle."); break; }
    const queue = ready.some(t => t.view === "machines" && t.clientDependencyTargetPct != null)
      ? operationsByCustomer(ready,pressure,flexibleDates) : ready;
    for (const t of queue) {
      pending.delete(t.id);
      for (const d of outgoing.get(t.id) ?? []) if (pending.has(d.successorId)) {
        const remaining = waiting.get(d.successorId)! - 1;
        waiting.set(d.successorId,remaining);
        if (remaining === 0) readyIds.push(d.successorId);
      }
      if (t.source === "DRAFT" || t.readiness !== "READY") {
        conflict(t.id, "DOSSIER_INCOMPLETE", "Terminez et validez la préparation de l’OF avant de le planifier.");
        continue;
      }
      if(t.external){
        let earliest=Math.max(ms(input.from),ms(requests.get(t.id)?.earliestStart??input.from));
        let unavailable=false;
        for(const d of incoming.get(t.id) ?? []){
          if(d.releasedQuantity>=t.quantity)continue;
          const parent=byId.get(d.predecessorId),date=predecessorDate(parent);
          if(!date||conflicted.has(d.predecessorId)){conflict(t.id,'PREDECESSOR_UNAVAILABLE','Le départ attend une étape précédente.',d.predecessorId);unavailable=true;break;}
          earliest=Math.max(earliest,ms(date.end)+d.lagMinutes*60000);
        }
        if(unavailable)continue;
        const requested=requests.get(t.id),actual=t.external.packages.flatMap(p=>p.departedAt&&(!t.cycleStartedAt||ms(p.departedAt)>=ms(t.cycleStartedAt))?[p.departedAt]:[]).sort()[0];
        let projection=externalCompletion(projectableExternalOrders(t.external),t.quantity,iso(earliest),input.resources,input.from,t.external.preparations,t.external.preparationIssues);
        const assumption=projection.fullReadyAt ? undefined : provisionalServiceReturn(iso(earliest),t.external);
        if(!projection.fullReadyAt&&assumption&&!t.external.supplierMaterialOrders?.length
          &&!t.external.acknowledgedServices?.length&&!t.external.packages.some(p=>p.promisedDate)
          &&!t.external.packages.some(p=>p.departedAt||p.issued>0||p.returned>0||p.released>0)){
          if(ms(assumption)<=earliest){conflict(t.id,'SUPPLIER_FORECAST_TOO_EARLY','Le retour prévu doit être postérieur à la fin des opérations précédentes.');continue;}
          projection={...projection,fullReadyAt:assumption,issues:[]};
          for(const message of t.procurementWarnings??[])result.conflicts.push({taskId:t.id,code:'PROCUREMENT_FORECAST',message,blocking:false});
        }
        if(!projection.fullReadyAt){for(const issue of projection.issues)conflict(t.id,'EXTERNAL_RETURN_UNAVAILABLE',issue);continue;}
        if(requested?.resourceIds && requested.resourceIds.join('|')!==t.resourceIds.join('|')){conflict(t.id,'EXTERNAL_SUPPLIER_FIXED','Le fournisseur est celui de la commande liée.');continue;}
        const slot={start:actual??iso(earliest),end:projection.fullReadyAt};
        if(ms(slot.end)<=ms(slot.start))slot.end=iso(ms(slot.start)+1);
        result.forecasts[t.id]=slot;
        if(!actual&&!t.locked&&t.commitment!=='DONE'&&t.commitment!=='STARTED'&&(!t.committed||t.committed.start!==slot.start||t.committed.end!==slot.end))
          result.changes.push({taskId:t.id,before:t.committed,beforeResourceIds:t.resourceIds,after:slot,resourceIds:t.resourceIds});
        continue;
      }
      if (t.locked || t.commitment === "STARTED" || t.commitment === "DONE") {
        if (requests.has(t.id)) conflict(t.id, "LOCKED", "Une opération commencée ou verrouillée conserve son créneau.");
        continue;
      }
      if (!t.estimate || operationCapacityMinutes(t, t.estimate, margin) <= 0) { conflict(t.id, "DURATION_MISSING", "Durée à définir."); continue; }
      const req = requests.get(t.id);
      let ids = req?.autoAssign ? [...new Set(t.eligibleResourceIds)].filter(id => {
        const resource = resourceMap.get(id);
        return resource && (!resource.qualifiedTaskIds || resource.qualifiedTaskIds.includes(t.id));
      }).sort() : req?.resourceIds ?? t.resourceIds;
      const resources = ids.map(id => resourceMap.get(id)).filter((r): r is Resource => !!r);
      if (!ids.length || resources.length !== ids.length) {
        const issue=t.resourceIssues?.[0];
        conflict(t.id, issue?.code ?? "RESOURCE_MISSING", issue?.message ?? "Aucune ressource affectée ou admissible pour cette opération. Vérifiez les postes et les machines dans la préparation de l’OF."); continue;
      }
      if (ids.some(id => !t.eligibleResourceIds.includes(id)) ||
          resources.some(r => r.qualifiedTaskIds && !r.qualifiedTaskIds.includes(t.id))) {
        conflict(t.id, "RESOURCE_NOT_QUALIFIED", "La ressource n'est pas qualifiée pour cette opération."); continue;
      }
      if (req?.autoAssign ? !resources.some(enabled) : !resources.every(enabled)) {
        conflict(t.id, "NO_CAPACITY", "Ressource indisponible. Choisissez une autre machine qualifiée ou vérifiez l’arrêt dans le parc.");
        continue;
      }
      let earliest = Math.max(ms(input.from), t.earliestStart ? ms(t.earliestStart) : 0, req ? ms(req.earliestStart) : 0);
      if (!Number.isFinite(earliest)) { conflict(t.id, "DATE_INVALID", "Date de disponibilité manquante."); continue; }
      let blocked = false;
      for (const d of incoming.get(t.id) ?? []) {
        const parent = byId.get(d.predecessorId);
        // A partial transfer permits execution of that batch; the full-operation
        // finish forecast still waits for the balance from an external operation.
        if (d.transferQuantity !== null && d.releasedQuantity >= d.transferQuantity &&
          (!parent?.external || d.releasedQuantity>=t.quantity)) continue;
        const manualRoute = isManualRoute(d);
        // A stored forecast can guide the inspector, but cannot supply an
        // assembly when only its parent is selected for commitment.
        const missingInput = d.componentSupply && !affected.has(d.predecessorId) &&
          !parent?.committed && !(parent?.commitment === "DONE" && parent.actual?.end);
        const boundary = missingInput ? null : manualRoute ? parent?.actual?.start ?? result.forecasts[d.predecessorId]?.start ?? parent?.actual?.end : predecessorDate(parent)?.end;
        if (!boundary || conflicted.has(d.predecessorId)) {
          const cause=parent?.resourceIssues?.[0]?.message;
          conflict(t.id, "PREDECESSOR_UNAVAILABLE", `${parent?.label ?? 'L’étape précédente'} doit pouvoir être planifiée avant cette opération.${cause ? ' '+cause : ''}`, d.predecessorId); blocked = true; break;
        }
        earliest = Math.max(earliest, ms(boundary) + d.lagMinutes * 60000);
      }
      if (blocked) continue;
      // Unresolved physical blockers require a dated availability supplied by the owning module.
      if (t.blockers.length && !t.earliestStart) { conflict(t.id, "PREREQUISITE_MISSING", t.blockers.join(" · ")); continue; }
      if (align) steps.push({task:t, earliest, resources});
      const alternatives = req?.autoAssign ? resources.flatMap(resource => {
        const minutes = operationCapacityMinutes(t, t.resourceEstimates?.[resource.id] ?? t.estimate!, margin);
        if (!enabled(resource)) return [];
        const slot = capacitySlot([resource], occupied, earliest, minutes);
        return slot ? [{ slot, id: resource.id }] : [];
      }).sort((a,b) => ms(a.slot.end)-ms(b.slot.end) || ms(a.slot.start)-ms(b.slot.start) || a.id.localeCompare(b.id)) : [];
      const estimate = ids.length === 1 ? t.resourceEstimates?.[ids[0]] ?? t.estimate : t.estimate;
      const duration = operationCapacityMinutes(t, estimate, margin);
      const slot = req?.autoAssign ? alternatives[0]?.slot : capacitySlot(resources, occupied, earliest, duration);
      if (!slot) { conflict(t.id, "NO_CAPACITY", "Aucun créneau réalisable dans les calendriers chargés."); continue; }
      if (req?.autoAssign) ids = [alternatives[0].id];
      reserve(ids, slot); countMachineLoad(t,ids,slot); result.forecasts[t.id] = slot;
      for(const message of t.procurementWarnings??[])result.conflicts.push({taskId:t.id,code:'PROCUREMENT_FORECAST',message,blocking:false});
      if (!t.committed || t.committed.start !== slot.start || t.committed.end !== slot.end ||
        ids.join("|") !== t.resourceIds.join("|")) result.changes.push({ taskId: t.id, before: t.committed, beforeResourceIds: t.resourceIds, after: slot, resourceIds: ids });
    }
  }
  if (align && steps.length === requests.size && !conflicted.size) {
    alignAdvance(steps, ms(input.advanceFinishBy!), outgoing, occupied, margin, result);
  }
  // A fixed downstream commitment that has become impossible is surfaced; never silently moved.
  for (const d of dependencies) {
    if (input.manualPlacement && !affected.has(d.predecessorId)) continue;
    if (d.componentSupply && !affected.has(d.predecessorId) && !affected.has(d.successorId)) continue;
    const child = byId.get(d.successorId);
    const manualRoute = isManualRoute(d);
    const parent = byId.get(d.predecessorId);
    const before = result.forecasts[d.predecessorId], after = result.forecasts[d.successorId];
    const predecessorBoundary = manualRoute ? parent?.actual?.start ?? before?.start ?? parent?.actual?.end : before?.end;
    const successorStart = manualRoute ? child?.actual?.start ?? after?.start : after?.start;
    if ((child?.locked||child?.commitment==='STARTED'||(d.componentSupply && child?.committed && !affected.has(child.id))) && predecessorBoundary && successorStart && ms(predecessorBoundary) + d.lagMinutes * 60000 > ms(successorStart) &&
      !(d.transferQuantity !== null && d.releasedQuantity >= d.transferQuantity && (!byId.get(d.predecessorId)?.external||d.releasedQuantity>=child.quantity)))
      conflict(child.id, "LOCKED_DEPENDENCY", "Le créneau verrouillé précède la disponibilité du prérequis.", d.predecessorId);
  }
  result.feasible = !result.conflicts.some(conflict => conflict.blocking !== false);
  return result;
}
type AdvanceStep = { task: CentralTask; earliest: number; resources: Resource[] };

/** For a serial routing the first pass proves the earliest reachable input
 * of each step. A single backwards pass can therefore move the finish as
 * close as possible to the deadline without starving any predecessor.
 * Never expose an incomplete adjustment or reuse other OFs' capacity. */
function alignAdvance(steps: AdvanceStep[], deadline: number, outgoing: Map<string, Dependency[]>,
  occupied: Map<string, Interval[]>, margin: number, result: ScheduleResult) {
  if (!steps.length || steps.length !== result.changes.length || !Number.isFinite(deadline)) return;
  const active = steps.map(({ task }) => (outgoing.get(task.id) ?? []).filter(edge =>
    edge.transferQuantity === null || edge.releasedQuantity < edge.transferQuantity));
  if (!steps.every(({task}, i) => task.ofId && task.ofId === steps[0].task.ofId && task.source === "OPERATION" &&
      task.commitment === "FORECAST" && !task.machiningSeries && !task.external && !task.actual &&
      result.changes[i].taskId === task.id && (i === steps.length - 1 ||
        active[i].some(edge => edge.successorId === steps[i+1].task.id && edge.lagMinutes >= 0)))) return;

  // Only free the tentative slots from this invocation. Capacity aliases,
  // existing events and additional bookings remain exactly as loaded.
  const temporary = new Set(result.changes.map(change => change.after));
  const fixed = new Map<string, Interval[]>();
  const chosen = new Map<string, { slot: Interval; id: string }>();
  for (let i = steps.length - 1; i >= 0; i--) {
    const { task, earliest, resources } = steps[i];
    let end = deadline;
    for (const edge of active[i]) {
      const successor = chosen.get(edge.successorId)?.slot ?? result.forecasts[edge.successorId];
      if (successor) end = Math.min(end, ms(successor.start) - edge.lagMinutes * 60000);
    }
    const candidates = resources.flatMap(resource => {
      const id = resource.capacityId ?? resource.id;
      if (!fixed.has(id)) fixed.set(id, (occupied.get(id) ?? []).filter(slot => !temporary.has(slot)));
      const minutes = operationCapacityMinutes(task, task.resourceEstimates?.[resource.id] ?? task.estimate!, margin);
      const slot = capacitySlot([resource], fixed, earliest, minutes, end);
      return slot ? [{ slot, id: resource.id }] : [];
    });
    const best = candidates.sort((a,b) => ms(b.slot.end)-ms(a.slot.end) ||
      ms(b.slot.start)-ms(a.slot.start) || a.id.localeCompare(b.id))[0];
    if (!best) return;
    chosen.set(task.id, best);
  }
  for (const change of result.changes) {
    const selected = chosen.get(change.taskId)!;
    result.forecasts[change.taskId] = change.after = selected.slot;
    change.resourceIds = [selected.id];
  }
}
export function intervalsOverlap(a: Interval, b: Interval): boolean { return intersects(a, b); }
