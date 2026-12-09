// The list and the closure guard must agree on which receipts are posted.
export function ofReceiptStateSql(ofId: "o.id" | "$1::bigint") {
  return `
    SELECT COALESCE(SUM(qty_ok) FILTER (WHERE valid), 0)::float8 AS received_qty_ok,
           COUNT(*) FILTER (WHERE valid IS NOT TRUE)::int AS invalid_receipt_count
    FROM (
      SELECT r.qty_ok,
             m.status = 'POSTED'
             AND m.movement_type = 'IN'::public.movement_type
             AND m.source_document_type = 'OF'
             AND m.source_document_id = r.of_id::text
             AND m.qty = r.qty_ok
             AND EXISTS (
               SELECT 1 FROM public.of_output_lots l
               WHERE l.of_id = r.of_id AND l.lot_id = r.lot_id
             ) AS valid
      FROM public.of_receipts r
      LEFT JOIN public.stock_movements m ON m.id = r.stock_movement_id
      WHERE r.of_id = ${ofId}
    ) receipts`;
}

export const OF_FLOW_JOINS = `
  CROSS JOIN LATERAL (
    SELECT COUNT(*)::int AS total_ops,
           COUNT(*) FILTER (WHERE op.status = 'DONE')::int AS done_ops
    FROM public.of_operations op
    LEFT JOIN public.of_revisions rev ON rev.id = op.revision_id
    WHERE op.of_id = o.id AND op.status::text <> 'CANCELLED'
      AND (op.revision_id IS NULL OR rev.statut = 'ACTIVE')
      AND NOT EXISTS (
        SELECT 1 FROM public.of_preplan_dossier_revisions h WHERE h.revision_id = op.revision_id
      )
  ) ops
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN o.statut NOT IN ('EN_COURS', 'EN_PAUSE', 'TERMINE', 'CLOTURE')
        OR ops.total_ops = 0 OR ops.done_ops <> ops.total_ops THEN 'ACTIVE'
      WHEN (
        SELECT invalid_receipt_count = 0 AND received_qty_ok > 0
          AND o.quantite_bonne::float8 - received_qty_ok <= 1e-9
        FROM (${ofReceiptStateSql("o.id")}) receipt_state
      ) THEN 'DONE'
      ELSE 'STOCK'
    END AS flow_stage
  ) flow`;
