import { receiptStillIntactSql } from "../../production/repository/receipt-print-safety"

// Both the list and the single print action must prove the same relationship.
// $1 receipt, $2 line. $3 movement, $4 lot and $5 OF are all required for a print.
export const returnLabelEvidenceSql = `
  WITH events AS (
    SELECT e.id, e.created_at, e.receipt_line_id, e.details,
      line.commande_fournisseur_ligne_id AS order_line_id, line.lot_id AS source_lot_id,
      e.event_type='SUBCONTRACT_QUARANTINE_STOCK' AS isolated,
      CASE WHEN e.event_type='SUBCONTRACT_QUARANTINE_STOCK' THEN e.details->'quarantineLabels'
           ELSE e.details->'labels' END AS plan,
      CASE WHEN e.event_type='SUBCONTRACT_QUARANTINE_STOCK' THEN e.details->>'movementId'
           ELSE e.details->>'stockMovementId' END AS stock_id
    FROM public.reception_fournisseur_lignes line
    JOIN public.receptions_fournisseurs rf ON rf.id=line.reception_id
    JOIN public.commande_fournisseur_ligne order_line ON order_line.id=line.commande_fournisseur_ligne_id
      AND order_line.type='SOUS_TRAITANCE'
    JOIN public.reception_processing_events e ON e.receipt_line_id=line.id
    WHERE rf.id=$1::uuid AND line.id=$2::uuid AND rf.origin_type='SUPPLIER'
      AND rf.status IN ('OPEN','CLOSED') AND rf.confirmation_state IS DISTINCT FROM 'DRAFT'
      AND NOT line.processing_reconciliation_required
      AND ((e.event_type='SUBCONTRACT_QUARANTINE_STOCK' AND e.details->>'destination'='QUARANTINE')
        OR (e.event_type='SUBCONTRACT_FINISHED_STOCK' AND e.details->>'destination'='FINISHED_STOCK'))
  )
  SELECT m.id::text AS movement_id, m.movement_no, m.qty::float8 AS quantity, ml.unite AS unit,
         lot.id::text AS lot_id, lot.lot_code, treatment.lot_code AS tr_reference,
         o.id::int AS of_id, o.numero AS of_number, trace.mp_references,
         ev.isolated, ev.details->>'originId' AS origin_id, ev.details->>'sourceIssueId' AS issue_id,
         ev.details->'laneDistribution' AS distribution, ev.plan,
         (lot.lot_status::text=CASE WHEN ev.isolated THEN 'QUARANTAINE' ELSE 'LIBERE' END
           AND ${receiptStillIntactSql("m")}
           AND (ev.isolated OR receipt.result_payload->'label_batches'=ev.plan->'batches')) AS printable
  FROM events ev
  JOIN public.stock_movements m ON m.id=(CASE WHEN ev.stock_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
         THEN ev.stock_id::uuid END)
    AND m.status='POSTED' AND m.movement_type='IN' AND m.qty>0 AND ev.details->'quantity'=to_jsonb(m.qty)
  JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.qty=m.qty AND ml.article_id=m.article_id
  JOIN public.lots lot ON lot.id=ml.lot_id AND lot.article_id=ml.article_id
  JOIN public.lots treatment ON treatment.id=ev.source_lot_id AND treatment.id<>lot.id
  JOIN LATERAL (
    SELECT op.of_id,array_remove(array_agg(DISTINCT mp.lot_code::text ORDER BY mp.lot_code::text),NULL) AS mp_references
    FROM public.reception_subcontract_origins b
    JOIN public.subcontract_work_packages p ON p.id=b.package_id AND p.supplier_order_line_id=ev.order_line_id
    JOIN public.of_operations op ON op.id=p.of_operation_id
    JOIN public.subcontract_work_package_ledger issued ON issued.id=b.issue_event_id
      AND issued.package_id=p.id AND issued.event_type='ISSUE'
    JOIN public.subcontract_work_package_ledger returned ON returned.id=b.return_event_id
      AND returned.package_id=p.id AND returned.event_type='RETURN' AND returned.lot_id=ev.source_lot_id
    -- A second treatment can ship the first TR. The immutable purchase
    -- origin is the material reference. Unknown origins stay blank.
    LEFT JOIN public.subcontract_purchase_origins origin ON origin.line_id=p.supplier_order_line_id
      AND origin.operation_id=op.id AND origin.of_id=op.of_id
    LEFT JOIN public.lots mp ON mp.id=origin.material_origin_id
    WHERE b.receipt_line_id=ev.receipt_line_id AND (
      (ev.isolated AND b.id::text=ev.details->>'originId' AND issued.id::text=ev.details->>'sourceIssueId')
      OR (NOT ev.isolated AND op.id::text=ev.details->>'operationId' AND ev.details->'originIds' ? b.id::text))
    GROUP BY op.of_id
    UNION ALL
    SELECT op.of_id,ARRAY[]::text[]
    FROM public.subcontract_supplier_receipt_proofs proof
    JOIN public.of_operations op ON op.id=proof.operation_id
    WHERE NOT ev.isolated AND ev.details->>'materialProvider'='SUPPLIER'
      AND proof.receipt_line_id=ev.receipt_line_id AND proof.order_line_id=ev.order_line_id
      AND proof.lot_id=ev.source_lot_id AND op.id::text=ev.details->>'operationId'
      AND ev.details->>'sourceLotId'=ev.source_lot_id::text
  ) trace ON true
  JOIN public.ordres_fabrication o ON o.id=trace.of_id
  LEFT JOIN public.of_receipts receipt ON receipt.stock_movement_id=m.id AND receipt.lot_id=lot.id
    AND receipt.of_id=o.id AND receipt.qty_ok=m.qty AND receipt.quality_status='LIBERE'
    AND receipt.id::text=ev.details->>'productionReceiptId'
  WHERE ($3::uuid IS NULL OR m.id=$3::uuid) AND ($4::uuid IS NULL OR lot.id=$4::uuid) AND ($5::bigint IS NULL OR o.id=$5::bigint)
    AND NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
    AND ((ev.isolated AND m.source_document_type='RECEPTION_FOURNISSEUR' AND m.source_document_id=ev.receipt_line_id::text
      AND m.reason_code='SUBCONTRACT_QUARANTINE' AND ev.details->>'sourceLotId'=treatment.id::text
      AND ev.details->>'lotId'=lot.id::text)
      OR (NOT ev.isolated AND receipt.id IS NOT NULL AND m.source_document_type='OF'
        AND m.source_document_id=o.id::text AND m.reason_code='OF_RECEIPT' AND ev.details->>'stockLotId'=lot.id::text))
  ORDER BY ev.created_at,ev.id`
