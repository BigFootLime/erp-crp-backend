import type { PoolClient } from "pg"
import type { PreparationOrder } from "./production-preparation.repository"

type PreviousMaterial = {
  order_id: number
  number: string
  reference: string | null
  articles: { id: string; code: string; designation: string }[]
}

/** Advisory only. The previous cut, never a default for a new reservation.
 * No supplier, cost or customer details leave this projection. */
export async function lastCutMaterial(
  db: Pick<PoolClient, "query">,
  order: Pick<PreparationOrder, "id" | "piece_technique_id" | "client_id">,
) {
  const { rows } = await db.query<PreviousMaterial>(
    `WITH history AS (
      SELECT o.id AS order_id, o.numero, o.piece_technique_version_id,
             d.id AS debit_id, d.created_at
      FROM public.ordres_fabrication o
      JOIN public.of_operations op ON op.of_id=o.id
      JOIN public.production_material_debits d ON d.operation_id=op.id AND d.of_id=o.id
      WHERE o.piece_technique_id=$1::uuid AND o.client_id IS NOT DISTINCT FROM $2
        AND o.id < $3 AND o.statut <> 'ANNULE'
        AND d.compensates_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.production_material_debits x WHERE x.compensates_id=d.id)
    ), materials AS (
      SELECT DISTINCT h.order_id, h.numero, h.piece_technique_version_id, h.created_at, a.id, a.code, a.designation
      FROM history h
      JOIN public.production_material_debit_sources s ON s.debit_id=h.debit_id
      JOIN public.stock_movements m ON m.id=s.stock_movement_id AND m.status='POSTED'
      JOIN public.articles a ON a.id=m.article_id
    ), latest AS (
      SELECT order_id FROM materials ORDER BY created_at DESC,order_id DESC LIMIT 1
    )
    SELECT order_id::int, numero AS number, v.indice AS reference,
      jsonb_agg(jsonb_build_object('id',a.id,'code',a.code,'designation',a.designation) ORDER BY a.code,a.id) AS articles
    FROM (SELECT DISTINCT m.order_id, m.numero, m.piece_technique_version_id, m.id, m.code, m.designation
      FROM materials m JOIN latest USING (order_id)) a
    LEFT JOIN public.piece_technique_versions v ON v.id=a.piece_technique_version_id
    GROUP BY order_id, numero, v.indice`,
    [order.piece_technique_id, order.client_id, order.id],
  )
  return rows[0] ?? null
}
