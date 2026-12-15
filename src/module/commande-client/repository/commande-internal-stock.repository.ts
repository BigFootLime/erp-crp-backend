import type { PoolClient } from "pg";
import { ofReceiptStateSql } from "../../production/repository/of-flow.sql";

/** The standard internal order has no outbound document. Preserve the historic
 * shipping workflow when a delivery already exists and for contract calls. */
export const internalStockOrderSql = `CASE
  WHEN cc.order_type IS DISTINCT FROM 'INTERNE' OR COALESCE(cc.internal_order_purpose, 'STANDARD') <> 'STANDARD' THEN false
  ELSE NOT EXISTS (
    SELECT 1 FROM public.bon_livraison bl
    WHERE bl.commande_id = cc.id
  ) AND NOT EXISTS (
    SELECT 1 FROM public.commande_ligne l
    JOIN public.bon_livraison_ligne bll ON bll.commande_ligne_id = l.id
    WHERE l.commande_id = cc.id
  )
END`;

/** Run after the order lock and the normal quality checks. A posting cannot
 * cover another line, a missing OF, a cancelled output or a part still on hold.
 * Later consumption must not erase a valid historical stock entry. */
export async function internalStockCovered(tx: Pick<PoolClient, "query">, orderId: number) {
  const result = await tx.query<{ covered: boolean }>(`
    WITH stock_outputs AS (
      SELECT o.id, o.commande_ligne_id, o.parent_of_id, o.quantite_bonne, o.statut,
        balance.received_qty_ok::numeric AS posted, balance.invalid_receipt_count,
        NOT EXISTS (
          SELECT 1
          FROM public.of_receipts r
          LEFT JOIN public.lots lot ON lot.id = r.lot_id
          WHERE r.of_id = o.id AND r.qty_ok > 0 AND (
            lot.lot_status IS DISTINCT FROM 'LIBERE' OR r.qty_ok IS DISTINCT FROM (
              SELECT SUM(a.quantity) FROM public.production_receipt_lane_assignments a WHERE a.receipt_id = r.id
            )
          )
        ) AS released
      FROM public.ordres_fabrication o
      LEFT JOIN public.commande_ligne l ON l.id = o.commande_ligne_id
      CROSS JOIN LATERAL (${ofReceiptStateSql("o.id")}) balance
      WHERE (o.commande_id = $1 OR l.commande_id = $1) AND o.statut::text <> 'ANNULE'
    )
    SELECT EXISTS (SELECT 1 FROM public.commande_ligne WHERE commande_id = $1)
      AND EXISTS (SELECT 1 FROM stock_outputs)
      AND NOT EXISTS (
        SELECT 1 FROM stock_outputs
        WHERE statut::text NOT IN ('TERMINE','CLOTURE')
          OR invalid_receipt_count <> 0 OR NOT released
          OR quantite_bonne IS NULL OR posted <> quantite_bonne
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.commande_ligne l
        WHERE l.commande_id = $1 AND NOT EXISTS (
          SELECT 1 FROM stock_outputs p
          WHERE p.commande_ligne_id = l.id AND p.parent_of_id IS NULL
          HAVING SUM(p.posted) >= l.quantite AND SUM(p.posted) > 0
        )
      ) AS covered
  `, [orderId]);
  return result.rows[0]?.covered === true;
}

export async function skipInternalShipping(tx: Pick<PoolClient, "query">, orderId: number, actor: number | null) {
  await tx.query(`UPDATE public.commande_client_workflow_checkpoint
    SET status = 'skipped', completed_at = COALESCE(completed_at, now()), completed_by = COALESCE(completed_by, $2::int),
        metadata = COALESCE(metadata, '{}'::jsonb) || '{"skip_reason":"internal_stock_receipt"}'::jsonb, updated_at = now()
    WHERE commande_id = $1 AND checkpoint_code IN ('delivery', 'invoicing')
      AND status IN ('pending', 'active')`, [orderId, actor]);
}
