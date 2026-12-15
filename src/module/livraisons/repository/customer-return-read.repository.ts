import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { returnBlocker, type ReturnHeader, type ReturnSource } from "../domain/customer-returns";

export async function returnHeader(tx: PoolClient, id: string, lock: boolean) {
  const header = (await tx.query<ReturnHeader>(`SELECT id::text AS delivery_id, numero AS delivery_number,
    statut::text AS status, intercompany_request_id IS NOT NULL AS intercompany
    FROM public.bon_livraison WHERE id=$1::uuid ${lock ? "FOR UPDATE" : ""}`, [id])).rows[0];
  if (!header) throw new HttpError(404, "CUSTOMER_RETURN_NOT_FOUND", "Bon de livraison introuvable.");
  return header;
}

export async function returnDestinations(tx: PoolClient, lock: boolean) {
  return (await tx.query<{ code: string; magasin_id: string; emplacement_id: number }>(`
    SELECT e.code, e.magasin_id::text, e.id::int AS emplacement_id
    FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
    JOIN public.locations l ON l.id=e.location_id
    WHERE e.location_type='QUARANTINE' AND e.is_active AND m.is_active AND m.stock_scope='NEW' AND e.allow_inbound
      AND e.allow_outbound AND NOT e.is_scrap AND l.warehouse_id IS NOT NULL
    ORDER BY e.id LIMIT 2 ${lock ? "FOR SHARE OF e,m" : ""}`)).rows;
}

// qty_consumed is the physical proof of dispatch. Never infer it from a billed or credited quantity.
// Cap each allocation independently, including split lines, and cap the line and stock issue as well.
export async function returnSources(tx: PoolClient, id: string) {
  return (await tx.query<ReturnSource>(`
    WITH previous AS MATERIALIZED (
      SELECT allocation_id,line_id,original_movement_line_id,quantity FROM public.delivery_customer_returns
      WHERE delivery_id=$1::uuid
    ), per_allocation AS (
      SELECT allocation_id,sum(quantity) AS qty FROM previous GROUP BY allocation_id
    ), per_line AS (
      SELECT line_id,sum(quantity) AS qty FROM previous GROUP BY line_id
    ), per_issue AS (
      SELECT original_movement_line_id,sum(quantity) AS qty FROM previous GROUP BY original_movement_line_id
    )
    SELECT a.id::text AS allocation_id, b.id::text AS line_id, a.article_id::text,
      COALESCE(NULLIF(b.code_piece,''),p.code,'') AS reference, COALESCE(NULLIF(b.designation,''),p.designation,'') AS designation,
      a.lot_id::text, l.lot_code, a.qty_consumed::float8 AS shipped, COALESCE(pa.qty,0)::float8 AS returned,
      GREATEST(0,trunc(LEAST(a.qty_consumed-COALESCE(pa.qty,0),
         b.quantite-COALESCE(pl.qty,0),ml.qty-COALESCE(pi.qty,0)),3))::float8 AS remaining,
      ml.unite AS unit, ml.id::text AS movement_line_id, m.id::text AS movement_id, p.article_category AS category
    FROM public.bon_livraison_ligne b
    JOIN public.bon_livraison_ligne_allocations a ON a.bon_livraison_ligne_id=b.id
    JOIN public.stock_movement_lines ml ON ml.id=a.stock_movement_line_id AND ml.lot_id=a.lot_id
      AND ml.article_id=a.article_id AND ml.src_magasin_id=a.magasin_id AND ml.src_emplacement_id=a.emplacement_id
    JOIN public.stock_movements m ON m.id=ml.movement_id AND m.status='POSTED' AND m.movement_type='OUT'
      AND m.source_document_type='BON_LIVRAISON' AND m.source_document_id=b.bon_livraison_id::text
      AND m.reason_code='BON_LIVRAISON_SHIPMENT' AND m.reversal_of_id IS NULL
    JOIN public.lots l ON l.id=a.lot_id AND l.article_id=a.article_id
    JOIN public.articles p ON p.id=a.article_id AND p.stock_managed AND p.is_active AND p.lot_tracking
      AND p.consumption_mode IS DISTINCT FROM 'GLOBAL_PACK' AND NOT COALESCE(l.is_consumable_pack,false)
      AND p.article_category IN ('fabrique','achat')
    LEFT JOIN per_allocation pa ON pa.allocation_id=a.id
    LEFT JOIN per_line pl ON pl.line_id=b.id
    LEFT JOIN per_issue pi ON pi.original_movement_line_id=ml.id
    WHERE b.bon_livraison_id=$1::uuid AND a.qty_consumed>0 AND a.qty_consumed<=a.quantite
      AND ml.qty=a.qty_consumed AND upper(trim(ml.unite))=upper(trim(a.unite))
      AND upper(trim(a.unite))=upper(trim(p.unite)) AND upper(trim(a.unite))=upper(trim(b.unite))
      AND NOT EXISTS (SELECT 1 FROM public.article_tool_links tools WHERE tools.article_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements r WHERE r.reversal_of_id=m.id AND r.status IN ('DRAFT','POSTED'))
    ORDER BY b.ordre,l.lot_code,a.id`, [id])).rows;
}

async function returnHistory(tx: PoolClient, id: string) {
  return (await tx.query(`
    SELECT r.id::text,r.allocation_id::text,r.line_id::text,o.lot_code AS origin_lot_code,r.lot_id::text,l.lot_code,
      r.quantity::float8,r.unit,r.reason,r.movement_id::text,m.movement_no,r.location_code,r.received_at,l.lot_status,
      q.id::text AS control_id,q.reference AS control_reference,d.decision
    FROM public.delivery_customer_returns r
    JOIN public.lots o ON o.id=r.origin_lot_id JOIN public.lots l ON l.id=r.lot_id
    JOIN public.stock_movements m ON m.id=r.movement_id
    LEFT JOIN LATERAL (
      SELECT c.id,c.reference FROM public.quality_control c
      WHERE c.lot_id=r.lot_id AND c.source_type='LOT' AND c.source_id=r.lot_id::text
        AND c.trigger_type='RECHECK' AND c.status::text<>'CANCELLED'
      ORDER BY c.control_date DESC,c.id DESC LIMIT 1
    ) q ON true
    LEFT JOIN LATERAL (
      SELECT x.decision FROM public.quality_release_decision x
      WHERE x.quality_control_id=q.id AND x.object_type='LOT' AND x.object_id=r.lot_id::text
      ORDER BY x.decided_at DESC,x.id DESC LIMIT 1
    ) d ON true
    WHERE r.delivery_id=$1::uuid ORDER BY r.received_at DESC,r.id DESC`, [id])).rows;
}

export async function readCustomerReturns(id: string, authorized: boolean) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const header = await returnHeader(tx, id, false);
    const locations = authorized ? await returnDestinations(tx, false) : [];
    const sources = await returnSources(tx, id);
    const returns = await returnHistory(tx, id);
    const blocker = returnBlocker(header, authorized, locations.length, sources);
    await tx.query("COMMIT");
    return {
      delivery_id: header.delivery_id, delivery_number: header.delivery_number,
      can_receive: !blocker, blocker: blocker?.message ?? null,
      quarantine_code: locations.length === 1 ? locations[0].code : null,
      allocations: sources.map(({ category: _category, movement_line_id: _issue, movement_id: _movement, ...line }) => line), returns,
    };
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

// No joins by price, article, amount or customer reference. A credit is never authority to move stock.
export async function creditDeliveryLinks(id: number) {
  return (await pool.query(`
    SELECT c.avoir_line_id::text AS credit_line_id,min(bl.id::text) AS delivery_id,
      min(bl.numero) AS delivery_number,min(line.id::text) AS line_id
    FROM public.avoir av
    JOIN public.avoir_source_allocations c ON c.avoir_id=av.id AND c.facture_id=av.facture_id
    JOIN public.facture f ON f.id=c.facture_id AND f.client_id=av.client_id
    JOIN public.facture_source_allocations src ON src.facture_id=c.facture_id AND src.facture_ligne_id=c.facture_ligne_id
      AND src.allocation_status='CONSUMED'
    LEFT JOIN public.bon_livraison_ligne line ON line.id=CASE WHEN src.source_type='DELIVERY_LINE'
      AND src.source_line_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN src.source_line_id::uuid END
    LEFT JOIN public.bon_livraison bl ON bl.id=line.bon_livraison_id AND bl.id::text=src.source_id
      AND bl.client_id=f.client_id AND bl.statut IN ('SHIPPED','DELIVERED') AND bl.intercompany_request_id IS NULL
    WHERE av.id=$1 AND av.statut='ISSUED' AND c.source_type='INVOICE_LINE'
      AND c.allocation_status='CONSUMED' AND c.quantity_credited>0
    GROUP BY c.avoir_line_id
    HAVING count(*)=count(bl.id) AND count(DISTINCT line.id)=1
    ORDER BY c.avoir_line_id`, [id])).rows;
}
