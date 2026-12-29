import { customerReleaseSql, postedMovementSql, supplierDisposalSql } from "./supplier-nc-evidence.sql";
import type { PoolClient } from "pg";

export const SUBCONTRACT_FINISHED_LOT = "SUBCONTRACT_FINISHED_LOT";
export const SUBCONTRACT_FINISHED_STOCK = "SUBCONTRACT_FINISHED_STOCK";
export const SUBCONTRACT_QUARANTINE_STOCK = "SUBCONTRACT_QUARANTINE_STOCK";
export const SUBCONTRACT_WIP_RELEASED = "SUBCONTRACT_WIP_RELEASED";
export const SUBCONTRACT_CUSTOMER_RELEASE = "SUBCONTRACT_CUSTOMER_RELEASE";

export function acceptedSubcontractQuarantineSql(line: string) {
  return `COALESCE((SELECT sum((e.details->>'quantity')::numeric) FROM public.reception_processing_events e
    JOIN public.stock_movements m ON m.id=(e.details->>'quarantineOutboundMovementId')::uuid AND ${postedMovementSql("m")}
    WHERE e.receipt_line_id=${line} AND e.event_type='${SUBCONTRACT_CUSTOMER_RELEASE}'
      AND ${customerReleaseSql("e","m",true)}),0)`;
}

export function finishedSubcontractQuantitySql(line: string) {
  return `COALESCE((SELECT sum((e.details->>'quantity')::numeric) FROM public.reception_processing_events e
    JOIN public.of_receipts receipt ON receipt.id=(e.details->>'productionReceiptId')::uuid
    JOIN public.stock_movements m ON m.id=receipt.stock_movement_id AND ${postedMovementSql("m")}
    WHERE e.receipt_line_id=${line} AND e.event_type='${SUBCONTRACT_FINISHED_STOCK}'),0)`;
}

export function disposedSubcontractQuarantineSql(line: string) {
  return `(COALESCE((SELECT sum(d.qty) FROM public.reception_processing_events e
    JOIN public.non_conformity nc ON nc.id=(e.details->>'nonConformityId')::uuid AND nc.status::text NOT IN('CANCELLED')
    JOIN public.non_conformity_dispositions d ON d.non_conformity_id=nc.id AND d.disposition_type IN ('SCRAP','RETURN_SUPPLIER')
    JOIN public.stock_movements m ON m.id=d.stock_movement_id AND ${postedMovementSql("m")}
    WHERE e.receipt_line_id=${line} AND e.event_type='${SUBCONTRACT_QUARANTINE_STOCK}'
      AND nc.reception_ligne_id=e.receipt_line_id AND e.details->>'lotId'=nc.lot_id::text
      AND ${supplierDisposalSql("d","m")}
      AND EXISTS(SELECT 1 FROM public.stock_movement_lines ml WHERE ml.movement_id=m.id
        AND ml.lot_id=nc.lot_id AND ml.qty=d.qty AND ml.article_id=m.article_id
        AND upper(trim(ml.unite))=upper(trim(nc.unite)))),0)
    + COALESCE((SELECT sum((e.details->>'quantity')::numeric) FROM public.reception_processing_events e
      JOIN public.stock_movements m ON m.id=(e.details->>'movementId')::uuid AND ${postedMovementSql("m")}
      WHERE e.receipt_line_id=${line} AND e.event_type='${SUBCONTRACT_QUARANTINE_STOCK}'
        AND m.movement_type='IN' AND m.source_document_type='RECEPTION_FOURNISSEUR'
        AND m.source_document_id=e.receipt_line_id::text AND m.reason_code='SUBCONTRACT_QUARANTINE'
        AND e.details->'quantity'=to_jsonb(m.qty)
        AND EXISTS(SELECT 1 FROM public.stock_movement_lines ml WHERE ml.movement_id=m.id AND ml.qty=m.qty
          AND ml.lot_id::text=e.details->>'lotId' AND upper(trim(ml.unite))=upper(trim(e.details->>'unit')))
        AND e.details->>'disposition'='AS_IS' AND e.details->>'nonConformityId' IS NULL),0))`;
}

export async function readSubcontractFinishedLotEvidence(tx: Pick<PoolClient, "query">, lotId: string) {
  return (await tx.query<{ source_lot_id: string; receipt_line_id: string; quantity: number; unit: string; direct_consumed: number }>(
    `SELECT edge.parent_lot_id::text AS source_lot_id,e.receipt_line_id::text,edge.qty_contributed::float8 AS quantity,edge.unit_code AS unit,
      (SELECT COALESCE(sum(abs(l.qty)),0)::float8 FROM public.stock_movement_lines l JOIN public.stock_movements m ON m.id=l.movement_id
        WHERE l.lot_id=edge.child_lot_id AND ${postedMovementSql("m")} AND m.movement_type='OUT'
          AND m.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
          AND NOT EXISTS(SELECT 1 FROM public.stock_reservations reserved WHERE reserved.consumed_stock_movement_id=m.id AND reserved.lot_id=l.lot_id)
          AND NOT EXISTS(SELECT 1 FROM public.of_material_consumptions used WHERE used.stock_movement_line_id=l.id AND used.reservation_id IS NOT NULL)) AS direct_consumed
      FROM public.stock_lot_genealogy_edges edge
      JOIN public.reception_fournisseur_lignes line ON line.lot_id=edge.parent_lot_id
      JOIN public.reception_processing_events e ON e.receipt_line_id=line.id AND e.event_type=$2
        AND e.details->>'stockLotId'=edge.child_lot_id::text
      WHERE edge.child_lot_id=$1::uuid AND edge.operation_type='TRANSFORM'
      LIMIT 1`, [lotId, SUBCONTRACT_FINISHED_LOT])).rows[0] ?? null;
}
