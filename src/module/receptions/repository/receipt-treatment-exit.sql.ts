import { EXPLICIT_OPERATION_HOLD } from "../../production/repository/operation-nc-scope";
import { disposedSubcontractQuarantineSql, finishedSubcontractQuantitySql } from "./receipt-subcontract-stock-evidence";

/** A treatment may finish while Quality follows up on its NC. This never
 * releases a lot, closes the NC, or makes another receipt eligible. Every
 * active NC on the line must match its own posted disposal of the isolated
 * lot. The line's entire conforming quantity must already have been moved. */
export function treatmentExitProvenSql(line: "l.id" | "v.id") {
  return `(CASE WHEN COALESCE(d.open_nc,0)>0 THEN EXISTS (
    SELECT 1 FROM public.reception_fournisseur_lignes source
    JOIN public.non_conformity nc ON nc.reception_ligne_id=source.id
      AND nc.status::text NOT IN ('CANCELLED','CLOSED') AND nc.qty>0
    JOIN public.reception_processing_events q ON q.receipt_line_id=source.id
      AND q.event_type='SUBCONTRACT_QUARANTINE_STOCK'
      AND q.details->>'disposition'='SUPPLIER_NC' AND q.details->>'destination'='QUARANTINE'
      AND q.details->>'nonConformityId'=nc.id::text AND q.details->>'lotId'=nc.lot_id::text
      AND q.details->>'sourceLotId'=source.lot_id::text AND nc.lot_id<>source.lot_id
      AND q.details->'quantityIsolated'=to_jsonb(nc.qty) AND q.details->'quantity'=to_jsonb(nc.qty)
    JOIN public.reception_subcontract_origins origin ON origin.receipt_line_id=source.id
      AND origin.id::text=q.details->>'originId' AND origin.issue_event_id::text=q.details->>'sourceIssueId'
      AND q.details->'quantityGood'=to_jsonb(origin.quantity-nc.qty) AND origin.quantity>=nc.qty
    JOIN public.subcontract_work_packages p ON p.id=origin.package_id AND p.status<>'CANCELLED'
      AND p.supplier_order_line_id=source.commande_fournisseur_ligne_id AND p.of_operation_id=nc.of_operation_id
    JOIN public.of_operations op ON op.id=p.of_operation_id AND op.of_id=nc.of_id
    JOIN public.ordres_fabrication o ON o.id=op.of_id
    JOIN public.lots lot ON lot.id=nc.lot_id AND lot.lot_status='QUARANTAINE'
    JOIN public.stock_movements m ON m.id::text=q.details->>'movementId' AND m.qty=nc.qty
      AND m.source_document_id=source.id::text AND m.movement_type='IN'
      AND m.status='POSTED' AND m.reason_code='SUBCONTRACT_QUARANTINE'
    JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=nc.lot_id AND ml.qty=nc.qty
      AND upper(trim(ml.unite))=upper(trim(nc.unite))
    JOIN public.emplacements place ON place.id=ml.dst_emplacement_id
      AND place.location_type='QUARANTINE' AND place.location_id::text=q.details->>'quarantineLocationId'
    WHERE source.id=${line} AND NOT source.processing_reconciliation_required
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
        JOIN public.stock_movements sent ON sent.id=disp.stock_movement_id AND sent.status='POSTED'
          AND sent.qty=disp.qty AND disp.qty>0 AND sent.article_id=m.article_id
          AND sent.source_document_type='NON_CONFORMITY' AND sent.source_document_id=nc.reference
          AND (disp.disposition_type='RETURN_SUPPLIER' AND sent.movement_type='OUT' AND sent.reason_code='NC_RETURN_SUPPLIER'
            OR disp.disposition_type='SCRAP' AND sent.movement_type='SCRAP' AND sent.reason_code='NC_SCRAP')
        WHERE disp.non_conformity_id=nc.id AND upper(trim(disp.unite))=upper(trim(nc.unite))
          AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=sent.id AND rev.status='POSTED')
          AND EXISTS(SELECT 1 FROM public.stock_movement_lines move
            WHERE move.movement_id=sent.id AND move.qty=disp.qty AND move.lot_id=nc.lot_id
              AND move.src_emplacement_id=ml.dst_emplacement_id AND move.src_magasin_id=ml.dst_magasin_id
              AND upper(trim(move.unite))=upper(trim(nc.unite))))
    GROUP BY source.id HAVING count(DISTINCT nc.id)=d.open_nc
  ) ELSE false END)`;
}
