import { customerReleaseSql, postedMovementSql, supplierDisposalSql, SUPPLIER_NC_RECEIPT_JOINS } from "./supplier-nc-evidence.sql";
import { EXPLICIT_OPERATION_HOLD } from "../../production/repository/operation-nc-scope";
import { disposedSubcontractQuarantineSql, finishedSubcontractQuantitySql } from "./receipt-subcontract-stock-evidence";

/** A treatment may finish while Quality follows up on its NC. This never
 * releases a lot, closes the NC, or makes another receipt eligible. Every
 * active NC on the line must match its own posted disposal of the isolated
 * lot. The line's entire conforming quantity must already have been moved. */
export function treatmentExitProvenSql(line: "l.id" | "v.id") {
  return `(CASE WHEN COALESCE(d.open_nc,0)>0 THEN EXISTS (
    SELECT 1 FROM public.non_conformity nc
    ${SUPPLIER_NC_RECEIPT_JOINS}
    JOIN public.ordres_fabrication o ON o.id=op.of_id
    JOIN public.lots lot ON lot.id=nc.lot_id AND lot.lot_status='QUARANTAINE'
    JOIN public.emplacements place ON place.id=ml.dst_emplacement_id
      AND place.location_type='QUARANTINE' AND place.location_id::text=q.details->>'quarantineLocationId'
    WHERE nc.status::text NOT IN ('CANCELLED','CLOSED') AND nc.qty>0
      AND source.id=${line} AND NOT source.processing_reconciliation_required
      AND source.processing_policy='PIECES_CONTROLE_EMBALLAGE'
      AND NOT ${EXPLICIT_OPERATION_HOLD}
      AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
      AND EXISTS(SELECT 1 FROM public.reception_processing_events checked
        WHERE checked.receipt_line_id=source.id AND checked.event_type='SUBCONTRACT_RETURN_VERIFIED'
          AND checked.details->>'movementId'=m.id::text AND checked.details->>'nonConformityId'=nc.id::text
          AND checked.details->>'sourceIssueId'=origin.issue_event_id::text
          AND checked.details->>'verdict'='NON_CONFORME' AND checked.details->>'proofStatus' IN('VERIFIED','NOT_APPLICABLE')
          AND checked.details->'quantityGood'=q.details->'quantityGood'
          AND checked.details->'quantityIsolated'=q.details->'quantityIsolated'
          AND (origin.quantity=nc.qty OR checked.details->'goodAppearanceConfirmed'='true'::jsonb))
      AND source.qty_received=public.subcontract_receipt_transferred_968(source.id)
        +${finishedSubcontractQuantitySql("source.id")}+${disposedSubcontractQuarantineSql("source.id")}
      AND nc.qty=(
        SELECT sum(disp.qty)
        FROM public.non_conformity_dispositions disp
        JOIN public.stock_movements sent ON sent.id=disp.stock_movement_id AND ${postedMovementSql("sent")}
          AND sent.qty=disp.qty AND disp.qty>0 AND sent.article_id=m.article_id
          AND (${supplierDisposalSql("disp","sent")}
            OR (sent.source_document_id=nc.id::text AND disp.disposition_type='USE_AS_IS' AND EXISTS (
              SELECT 1 FROM public.reception_processing_events acceptance
              WHERE acceptance.receipt_line_id=source.id AND acceptance.event_type='SUBCONTRACT_CUSTOMER_RELEASE'
                AND acceptance.details->>'originId'=origin.id::text AND acceptance.details->>'sourceIssueId'=origin.issue_event_id::text
                AND acceptance.details->>'quarantineLotId'=nc.lot_id::text AND ${customerReleaseSql("acceptance","sent",true)})))
        WHERE disp.non_conformity_id=nc.id AND upper(trim(disp.unite))=upper(trim(nc.unite))
          AND EXISTS(SELECT 1 FROM public.stock_movement_lines move
            WHERE move.movement_id=sent.id AND move.qty=disp.qty AND move.lot_id=nc.lot_id
              AND move.src_emplacement_id=ml.dst_emplacement_id AND move.src_magasin_id=ml.dst_magasin_id
              AND upper(trim(move.unite))=upper(trim(nc.unite))))
    GROUP BY source.id HAVING count(DISTINCT nc.id)=d.open_nc
  ) ELSE false END)`;
}
