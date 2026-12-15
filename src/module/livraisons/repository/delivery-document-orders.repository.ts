import type { PoolClient } from "pg"

/** Restricted to document generation. Do not copy the full order into a customer PDF. */
export type DeliveryDocumentOrder = {
  order_number: string
  customer_reference: string | null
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
  lines: readonly T[]
): Promise<Array<T & { document_order: DeliveryDocumentOrder | null }>> {
  const orders = new Map<string, OrderRow>()
  if (clientId && lines.some((line) => line.commande_ligne_id != null)) {
    const result = await db.query<OrderRow>(
      `SELECT line.id::text AS line_id, cl.id::text AS order_line_id,
              cc.numero AS order_number, NULLIF(btrim(cc.code_client), '') AS customer_reference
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
        ? { order_number: order.order_number, customer_reference: order.customer_reference }
        : null,
    }
  })
}
