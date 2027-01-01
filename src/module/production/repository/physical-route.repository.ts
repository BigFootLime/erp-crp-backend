import type { PoolClient } from "pg"
import { barMachiningYield, physicalOperationTargets } from "../domain/physical-operation-quantities"
import { mixedBarStep } from "../domain/mixed-bar-cut"
import type { MonitorRoute, MonitorStage } from "../domain/workshop-monitor"
import { OPERATION_DEPENDENCY_EDGES } from "./of-operation-progress.sql"

// Keep the entire active route even when only one machine or day is visible.
// The workshop also reads this route with its quantities, transfers and lots.
export const PHYSICAL_ROUTE_SQL = `
    WITH route AS (
      SELECT op.id, op.of_id, op.phase, op.status, op.conversion_input_qty, op.conversion_output_qty,
        COALESCE(NULLIF(frozen.value->>'type_operation',''),source.type_operation::text) AS kind,
        lag(op.id) OVER (PARTITION BY op.of_id ORDER BY op.phase,op.id) AS predecessor
      FROM public.of_operations op
      JOIN public.ordres_fabrication o ON o.id=op.of_id
      LEFT JOIN public.pieces_techniques_operations source ON source.id=op.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE'
      LEFT JOIN LATERAL (
        SELECT value FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]'::jsonb))
        WHERE value->>'phase'=op.phase::text LIMIT 1
      ) frozen ON true
      WHERE op.of_id=ANY($1::bigint[]) AND (op.revision_id IS NULL OR EXISTS(
        SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'
      ))
    ), edges AS (${OPERATION_DEPENDENCY_EDGES}), phase AS (
      SELECT op.of_id, op.id, op.phase, op.kind, op.status,
        CASE WHEN op.conversion_input_qty>0 AND op.conversion_output_qty>0
          THEN jsonb_build_object('input',op.conversion_input_qty,'output',op.conversion_output_qty) END AS conversion`
export const PHYSICAL_ROUTE_RESULT_SQL = `
    )
    SELECT COALESCE(release.quantity,o.quantite_lancee)::float8 AS target,
      (SELECT jsonb_agg(to_jsonb(p)-'of_id' ORDER BY p.phase,p.id) FROM phase p WHERE p.of_id=o.id) AS stages,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('operationId',n.operation_id,'debitRule',n.debit_rule))
        FROM public.of_material_needs n WHERE n.of_id=o.id AND n.superseded_at IS NULL AND n.need_kind='MATIERE'
      ),'[]') AS needs,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('predecessor',e.predecessor,'successor',e.successor))
        FROM edges e JOIN route r ON r.id=e.successor WHERE r.of_id=o.id
      ),'[]') AS edges
    FROM public.ordres_fabrication o
    LEFT JOIN public.of_symmetric_split_members sm ON sm.of_id=o.id AND sm.member_role<>'COMMON'
    LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=sm.split_id
    WHERE o.id=ANY($1::bigint[]) AND EXISTS(SELECT 1 FROM route r WHERE r.of_id=o.id)`

type QuantityRoute = Pick<MonitorRoute, "target" | "needs" | "edges"> & {
  stages: Pick<MonitorStage, "id" | "status" | "kind" | "conversion">[]
}

export function physicalPhaseQuantities(route: QuantityRoute) {
  const stages = route.stages.filter(stage => stage.status !== "CANCELLED")
  const rule = barMachiningYield(stages, route.needs, route.edges)
  const explicit = stages.some(stage => stage.conversion != null)
  const targets = physicalOperationTargets(stages, route.target, rule)
  return stages.map(stage => ({
    id: stage.id,
    target: targets.get(stage.id)!,
    blank: stage.kind === "DECOUPE" && (explicit ||
      !mixedBarStep(route.needs.filter(need => need.operationId === stage.id).map(need => need.debitRule))),

  }))
}

export async function readPhysicalPhaseQuantities(tx: Pick<PoolClient, "query">, orderIds: number[]) {
  const output = new Map<string, { target: number; blank: boolean }>()
  if (!orderIds.length) return output
  const result = await tx.query<QuantityRoute>(`
    ${PHYSICAL_ROUTE_SQL}
      FROM route op
    ${PHYSICAL_ROUTE_RESULT_SQL}`, [[...new Set(orderIds)]])
  for (const route of result.rows) {
    for (const { id, target, blank } of physicalPhaseQuantities(route)) output.set(id, { target, blank })
  }
  return output
}
