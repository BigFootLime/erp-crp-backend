import type { PoolClient } from "pg"
import { projectWorkshopRoute, type MonitorRoute, type PhaseProgress } from "../domain/workshop-monitor"
import { OPERATION_DEPENDENCY_EDGES } from "./of-operation-progress.sql"

/** One set read for all orders visible on the current page. Independent
 * aggregates keep stock sources and transfers from multiplying declarations. */
export async function readWorkshopProgress(tx: Pick<PoolClient, "query">, orderIds: number[], scope:"STATION"|"SUPERVISION"="SUPERVISION") {
  const output = new Map<string,PhaseProgress>()
  if (!orderIds.length) return output
  const result = await tx.query<MonitorRoute>(`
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
          THEN jsonb_build_object('input',op.conversion_input_qty,'output',op.conversion_output_qty) END AS conversion,
        COALESCE(q.good,0) AS good, COALESCE(q.scrap,0) AS scrap,
        COALESCE(q.pending,0) AS pending, COALESCE(q.rework,0) AS rework,
        jsonb_build_object('good',COALESCE(cp.quantity_good,0),'scrap',COALESCE(cp.quantity_scrap,0),
          'pending',COALESCE(cp.quantity_pending_control,0)) AS opening,
        EXISTS(SELECT 1 FROM public.production_material_debits d
          WHERE d.operation_id=op.id AND d.quantity_kind='POTENTIAL' AND d.compensates_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM public.production_material_debits x WHERE x.compensates_id=d.id)) AS potential,
        CASE WHEN $2 AND op.status<>'DONE' THEN (
          SELECT l.lot_status FROM public.stock_reservations r
          JOIN public.of_material_needs n ON n.id=r.material_need_id AND n.superseded_at IS NULL
          JOIN public.lots l ON l.id=r.lot_id
          WHERE n.operation_id=op.id AND r.status='ACTIVE' AND r.qty_reserved>r.qty_consumed
            AND (r.expires_at IS NULL OR r.expires_at>now())
            AND l.lot_status IN ('QUARANTAINE','EN_ATTENTE','BLOQUE','REJETE','REBUT')
          ORDER BY l.id LIMIT 1
        ) END AS "reservedLotStatus",
        CASE WHEN $2 THEN '[]'::jsonb ELSE COALESCE((
          SELECT jsonb_agg(to_jsonb(t) ORDER BY successor) FROM (
            SELECT b.successor_operation_id AS successor, sum(b.quantity) AS quantity, sum(b.released_quantity) AS released
            FROM public.production_transfer_batches b WHERE b.operation_id=op.id GROUP BY b.successor_operation_id
          ) t
        ),'[]') END AS transfers,
        CASE WHEN $2 THEN '[]'::jsonb ELSE COALESCE((
          SELECT jsonb_agg(to_jsonb(l) ORDER BY code) FROM (
            SELECT DISTINCT lot.id,lot.lot_code AS code
            FROM public.production_material_debits d
            JOIN public.production_material_debit_sources s ON s.debit_id=d.id
            JOIN public.stock_reservations r ON r.id=s.reservation_id
            JOIN public.lots lot ON lot.id=r.lot_id
            WHERE d.operation_id=op.id AND d.compensates_id IS NULL
              AND NOT EXISTS(SELECT 1 FROM public.production_material_debits x WHERE x.compensates_id=d.id)
          ) l
        ),'[]') END AS lots
      FROM route op
      LEFT JOIN public.production_operation_quantities q ON q.operation_id=op.id
      LEFT JOIN public.data_cutover_wip_operation_checkpoints cp ON cp.of_operation_id=op.id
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
    WHERE o.id=ANY($1::bigint[]) AND EXISTS(SELECT 1 FROM route r WHERE r.of_id=o.id)`,
    [[...new Set(orderIds)],scope==='STATION'])
  for (const route of result.rows) {
    for (const progress of projectWorkshopRoute(route)) output.set(progress.operationId,progress)
  }
  return output
}
