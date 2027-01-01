import type { PoolClient } from "pg"

/** Restricted to document generation. Do not copy the full order into a customer PDF. */
export type DeliveryDocumentOrder = {
  order_number: string
  customer_reference: string | null
  shipment?: {
    ordered: string | null
    remaining: string | null
    lots: Array<{ lot: string | null; affair: string | null; plan: string | null; revision: string | null }>
  }
}

type SourceLine = { id: string; commande_ligne_id: string | number | null }
type OrderRow = DeliveryDocumentOrder & { line_id: string; order_line_id: string }

/**
 * A grouped BL has no single order. Resolve each persisted line, never the first
 * order in the header or a customer account code. A final dropship recipient is
 * not the purchasing party. Unlinked or conflicting lines get no reference.
 */
export async function withDeliveryDocumentOrders<T extends SourceLine>(
  db: Pick<PoolClient, "query">,
  deliveryId: string,
  clientId: string,
  lines: readonly T[],
  freezeShipment = false
): Promise<Array<T & { document_order: DeliveryDocumentOrder | null }>> {
  const orders = new Map<string, OrderRow>()
  if (clientId && lines.some((line) => line.commande_ligne_id != null)) {
    const result = await db.query<OrderRow>(
      `SELECT line.id::text AS line_id, cl.id::text AS order_line_id,
              cc.numero AS order_number, NULLIF(btrim(cc.code_client), '') AS customer_reference
              ${freezeShipment ? `, CASE WHEN bl.statut = 'SHIPPED' THEN jsonb_build_object(
                'ordered', CASE WHEN cl.unite IS NOT DISTINCT FROM line.unite THEN cl.quantite::text END,
                'remaining', (
                  SELECT CASE WHEN cl.unite IS NOT DISTINCT FROM line.unite
                        AND SUM(src.qty_ordered) = cl.quantite
                        AND COUNT(src.qty_delivered) = COUNT(*)
                      THEN GREATEST(0, cl.quantite - SUM(src.qty_delivered))::text END
                  FROM public.commande_ligne_affaire_allocation src
                  WHERE src.commande_id = cc.id AND src.commande_ligne_id = cl.id
                ),
                'lots', ARRAY(
                  SELECT jsonb_build_object(
                    'lot', stock.lot_code, 'affair', job.reference,
                    'plan', CASE WHEN part.id IS NOT NULL THEN revision.plan_reference END,
                    'revision', CASE WHEN part.id IS NOT NULL THEN revision.indice END
                  )
                  FROM public.bon_livraison_ligne_allocations allocation
                  LEFT JOIN public.lots stock ON stock.id = allocation.lot_id
                  LEFT JOIN public.piece_technique_versions revision ON
                    revision.id = COALESCE(stock.piece_technique_version_id, cl.piece_technique_version_id)
                    AND (cl.piece_technique_id IS NULL OR cl.piece_technique_id = revision.piece_technique_id)
                  LEFT JOIN public.pieces_techniques part ON part.id = revision.piece_technique_id
                    AND (
                      (part.commercial_scope = 'CLIENTS' AND (part.client_id IS NULL OR part.client_id = bl.client_id))
                      OR (part.commercial_scope IS NULL AND part.client_id = bl.client_id)
                    )
                  LEFT JOIN public.stock_reservations res ON res.id = allocation.reservation_id
                  LEFT JOIN public.commande_ligne_affaire_allocation src ON
                    src.id = COALESCE(allocation.commande_ligne_affaire_allocation_id, res.commande_ligne_affaire_allocation_id)
                    AND src.commande_ligne_id = cl.id AND src.commande_id = cc.id
                  LEFT JOIN public.affaire job ON job.id = src.livraison_affaire_id AND (job.client_id IS NULL OR job.client_id = bl.client_id)
                  WHERE allocation.bon_livraison_ligne_id = line.id
                  ORDER BY stock.lot_code, allocation.id
                )
              ) END AS shipment` : ""}
         FROM public.bon_livraison_ligne line
         JOIN public.bon_livraison bl ON bl.id = line.bon_livraison_id
         JOIN public.commande_ligne cl ON cl.id = line.commande_ligne_id
         JOIN public.commande_client cc ON cc.id = cl.commande_id AND cc.client_id = bl.client_id
        WHERE line.bon_livraison_id = $1::uuid AND bl.client_id = $2
          AND (bl.commande_id IS NULL OR bl.commande_id = cc.id)
          AND cc.order_type::text IS DISTINCT FROM 'INTERNE'
          AND bl.intercompany_request_id IS NULL AND bl.intercompany_destination_snapshot IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.cerp_intercompany_requests request
             WHERE request.supplier_sales_order_id = cc.id
          )
          AND NOT EXISTS (
            SELECT 1
              FROM public.bon_livraison_ligne_allocations allocation
              LEFT JOIN public.commande_ligne_affaire_allocation source
                ON source.id = allocation.commande_ligne_affaire_allocation_id
             WHERE allocation.bon_livraison_ligne_id = line.id
               AND allocation.commande_ligne_affaire_allocation_id IS NOT NULL
               AND (source.commande_id IS DISTINCT FROM cc.id OR source.commande_ligne_id IS DISTINCT FROM cl.id)
          )`,
      [deliveryId, clientId]
    )
    for (const row of result.rows) orders.set(row.line_id, row)
  }
  return lines.map((line) => {
    const order = orders.get(line.id)
    return {
      ...line,
      document_order: order && line.commande_ligne_id != null && order.order_line_id === String(line.commande_ligne_id)
        ? { order_number: order.order_number, customer_reference: order.customer_reference,
            ...(freezeShipment && order.shipment ? { shipment: order.shipment } : {}) }
        : null,
    }
  })
}
