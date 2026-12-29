import { barMachiningYield, physicalOperationTargets, physicalOutputForInput } from "./physical-operation-quantities"

export type MonitorStage = {
  id: string
  kind: string | null
  phase: number
  status: string
  conversion: { input: number; output: number } | null
  good: number
  scrap: number
  pending: number
  rework: number
  opening: { good: number; scrap: number; pending: number }
  reservedLotStatus?:string|null
  potential: boolean
  transfers: Array<{ successor: string; quantity: number; released: number }>
  lots: { id: string; code: string }[]
}
export type MonitorRoute = {
  target: number
  stages: MonitorStage[]
  needs: Parameters<typeof barMachiningYield>[1]
  edges: Parameters<typeof barMachiningYield>[2]
}

function round(value: number) {
  return Math.round(value * 10000) / 10000
}

/** One calculation per route. All dimensions below are per phase, not per
 * segment or operator. Never add quantities across successive operations. */
export function projectWorkshopRoute(route: MonitorRoute) {
  const stages = route.stages.filter(stage => stage.status !== "CANCELLED")
  const yieldRule = barMachiningYield(stages, route.needs, route.edges)
  const targets = physicalOperationTargets(stages, route.target, yieldRule)
  const byId = new Map(stages.map(stage => [stage.id,stage]))
  return stages.map(stage => {
    const target = targets.get(stage.id)!
    const output = round(stage.good + stage.opening.good)
    const scrap = round(stage.scrap + stage.opening.scrap)
    const pending = round(stage.pending + stage.opening.pending)
    const processed = round(output + scrap + pending + stage.rework)
    const declared = round(stage.good + stage.scrap + stage.pending + stage.rework)
    const direct = route.edges.filter(edge => edge.predecessor === stage.id)
    const next = direct.length === 1 ? byId.get(direct[0].successor) : undefined
    const conversion = yieldRule?.cutId === stage.id ? yieldRule.conversion : next?.conversion ?? null
    const potential = stage.potential || yieldRule?.cutId === stage.id
    const cutting = stage.kind === "DECOUPE"
    const material=route.needs.filter(need=>need.operationId===stage.id)
    const singleBlank=cutting && material.length>0 && material.every(need=>
      need.debitRule?.form==="BAR" && need.debitRule.piecesPerBlank===1)
    const isBlank = potential || singleBlank || (cutting && Boolean(conversion))
    const transfers = stage.transfers.flatMap(transfer => {
      const successor = byId.get(transfer.successor)
      if (!successor) return []
      const rate = yieldRule?.successorId === successor.id && yieldRule.cutId === stage.id
        ? yieldRule.conversion : successor.conversion
      return [{ phase:successor.phase, sent:transfer.quantity, released:transfer.released,
        resulting:physicalOutputForInput(transfer.released,rate) }]
    })
    return {
      ...(stage.reservedLotStatus ? {reservedLotStatus:stage.reservedLotStatus} : {}),
      operationId:stage.id, target, unit:isBlank ? "BLANK" as const : "PIECE" as const,
      good:output, scrap, pending, rework:stage.rework, declared, opening:stage.opening,
      remaining:round(Math.max(0, target-processed)), excess:round(Math.max(0, processed-target)),
      // Use the physical yield once. A potential is never finished inventory.
      potentialPieces:isBlank && (conversion || target === route.target)
        ? physicalOutputForInput(output,conversion) : null,
      transfers, lots:stage.lots,
    }
  })
}
export type PhaseProgress = ReturnType<typeof projectWorkshopRoute>[number]
