import type { CentralTask, Estimate, ScheduleResult } from "../types/planning-central.types"
import type { ScheduleInput } from "./central-scheduler"

function jointEstimate(a: Estimate | null, b: Estimate | null, sameCycle: boolean): Estimate | null {
  if (!a || !b) return null
  // A shared blank produces both references simultaneously. Keep the longer
  // forecast for that cycle. Ordinary series still run both batches in sequence.
  return {
    ...a,
    setupMinutes: Math.max(a.setupMinutes, b.setupMinutes),
    remainingMinutes: sameCycle ? Math.max(a.remainingMinutes,b.remainingMinutes) :
      a.remainingMinutes + b.remainingMinutes - Math.min(
      a.setupMinutes, b.setupMinutes, a.remainingMinutes, b.remainingMinutes
    ),
    provisional: a.provisional || b.provisional,
  }
}

function joinTasks(a: CentralTask, b: CentralTask, resources: Map<string, ScheduleInput["resources"][number]>): CentralTask {
  const eligible = a.eligibleResourceIds.filter(id => {
    const resource = resources.get(id)
    return resource?.kind === "MACHINE" && b.eligibleResourceIds.includes(id) &&
      (!resource.qualifiedTaskIds || (resource.qualifiedTaskIds.includes(a.id) && resource.qualifiedTaskIds.includes(b.id)))
  })
  const commonEstimates: Record<string, Estimate> = {}
  for (const id of eligible) {
    const estimate = jointEstimate(a.resourceEstimates?.[id] ?? a.estimate, b.resourceEstimates?.[id] ?? b.estimate, !!a.machiningSeries?.sharedBlank)
    if (estimate) commonEstimates[id] = estimate
  }
  const assignment = a.resourceIds.concat(b.resourceIds).find(id => eligible.includes(id))
  const later = (x:string|null, y:string|null) => !x ? y : !y || Date.parse(x) > Date.parse(y) ? x : y
  return {
    ...a,
    label: a.label + " · " + a.ofNumber + " + " + b.ofNumber,
    estimate: jointEstimate(a.estimate, b.estimate, !!a.machiningSeries?.sharedBlank), resourceEstimates: commonEstimates,
    resourceIds: assignment ? [assignment] : [], eligibleResourceIds: eligible,
    good: a.good + b.good, scrap: a.scrap + b.scrap, rework: a.rework + b.rework,
    released: a.released + b.released, quantity: a.quantity + b.quantity,
    blockers: [...new Set([...a.blockers, ...b.blockers])],
    earliestStart: later(a.earliestStart, b.earliestStart),
    due: !a.due ? b.due : !b.due || Date.parse(a.due) <= Date.parse(b.due) ? a.due : b.due,
    priority: Math.max(a.priority, b.priority),
    locked: a.locked || b.locked || a.commitment !== b.commitment,
    readiness: a.readiness === "READY" ? b.readiness : a.readiness,
    resourceIssues: [...(a.resourceIssues ?? []), ...(b.resourceIssues ?? [])],
  }
}

function conflict(taskId: string, code: string, message: string): ScheduleResult {
  return { feasible:false, changes:[], forecasts:{}, affected:[], conflicts:[{taskId,code,message}] }
}

/** Fold a common machining phase before capacity allocation. Both routes keep their own predecessors and releases. */
export function scheduleMachiningSeries(input: ScheduleInput, run: (physical: ScheduleInput) => ScheduleResult): ScheduleResult {
  if (!input.tasks.some(t => !!t.machiningSeries)) return run(input)
  const tasks = new Map(input.tasks.map(t => [t.id, t]))
  const resources = new Map(input.resources.map(r => [r.id, r]))
  const aliases = new Map<string, string>()
  const canonical = (id: string) => aliases.get(id) ?? id
  const requested = new Map<string,ScheduleInput["requested"][number]>()
  const selection = new Set(input.requested.map(r => r.taskId))
  for (const t of input.tasks) {
    const group = t.machiningSeries
    if (!group || aliases.has("op:" + group.follower)) continue
    const a = tasks.get("op:" + group.leader)
    const b = tasks.get("op:" + group.follower)
    if (!a || !b || a.id === b.id || a.machiningSeries?.groupId !== group.groupId || b.machiningSeries?.groupId !== group.groupId) {
      // Unrelated tasks can be loaded solely as existing capacity bookings.
      if (selection.has(t.id)) return conflict(t.id, "MACHINING_SERIES_INCOMPLETE", "Les deux OF doivent être disponibles pour planifier la série.")
      tasks.set(t.id,{...t,locked:true})
      continue
    }
    aliases.set(b.id, a.id)
    tasks.set(a.id, joinTasks(a,b,resources))
    tasks.delete(b.id)
  }
  for (const request of input.requested) {
    const taskId = canonical(request.taskId)
    const prev = requested.get(taskId)
    if (!prev) {
      requested.set(taskId, {...request,taskId})
      continue
    }
    const before = !prev.autoAssign && prev.resourceIds?.length ? prev.resourceIds : null
    const next = !request.autoAssign && request.resourceIds?.length ? request.resourceIds : null
    if (before && next && (before.length !== 1 || next.length !== 1 || before[0] !== next[0]))
      return conflict(taskId,"MACHINING_SERIES_RESOURCE_CONFLICT","Choisissez une seule machine pour les deux OF de la série.")
    if (Date.parse(request.earliestStart) > Date.parse(prev.earliestStart)) prev.earliestStart = request.earliestStart
    if (next) { prev.resourceIds = next; prev.autoAssign = false }
    else if (!before && request.autoAssign) prev.autoAssign = true
  }
  const dependencies = input.dependencies.map(edge => {
    const predecessorId = canonical(edge.predecessorId), successorId = canonical(edge.successorId)
    if (predecessorId === edge.predecessorId && successorId === edge.successorId && !tasks.get(successorId)?.machiningSeries &&
        !tasks.get(predecessorId)?.machiningSeries) return edge
    // A transfer from one order never releases the other. Evaluate each original edge independently.
    return { ...edge, predecessorId, successorId, routeSequence: false }
  })
  const result = run({...input,tasks:[...tasks.values()],requested:[...requested.values()],dependencies})
  const affected = new Set(result.affected)
  for (const [follower, leader] of aliases) {
    if (result.forecasts[leader]) result.forecasts[follower] = result.forecasts[leader]
    if (affected.has(leader)) affected.add(follower)
  }
  // One change writes exactly one physical planning event, even when both OFs were selected.
  return {...result,affected:[...affected].sort()}
}
