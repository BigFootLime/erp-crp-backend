/**
 * Ledger evidence shared by receipt reconciliation and traceability. The
 * aliases are fixed in the queries below, never supplied by a request.
 * An origin is an isolated child of the receipt, not a finished OF output.
 */
export const SUPPLIER_NC_RECEIPT_JOINS = `
  JOIN public.reception_fournisseur_lignes source ON source.id=nc.reception_ligne_id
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
  JOIN public.stock_movements m ON m.id::text=q.details->>'movementId' AND m.qty=nc.qty
    AND m.source_document_type='RECEPTION_FOURNISSEUR' AND m.source_document_id=source.id::text
    AND m.movement_type='IN' AND m.status='POSTED' AND m.reason_code='SUBCONTRACT_QUARANTINE'
  JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=nc.lot_id AND ml.qty=nc.qty
    AND ml.article_id=m.article_id AND upper(trim(ml.unite))=upper(trim(nc.unite))`;

export function postedMovementSql(alias: "m" | "sent" | "entry") {
  return `${alias}.status='POSTED' AND NOT EXISTS (
    SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=${alias}.id AND rev.status='POSTED')`;
}

export function supplierDisposalSql(disposition: "d" | "disp", movement: "m" | "sent") {
  return `(${movement}.source_document_type='NON_CONFORMITY' AND ${movement}.source_document_id=nc.reference
    AND ${movement}.qty=${disposition}.qty AND ${disposition}.qty>0
    AND upper(trim(${disposition}.unite))=upper(trim(nc.unite))
    AND ((${disposition}.disposition_type='RETURN_SUPPLIER' AND ${movement}.movement_type='OUT' AND ${movement}.reason_code='NC_RETURN_SUPPLIER')
      OR (${disposition}.disposition_type='SCRAP' AND ${movement}.movement_type='SCRAP' AND ${movement}.reason_code='NC_SCRAP')))`;
}

// Approval is separate from the stock exit. A later revocation prevents
// further transfers but cannot make the historical movement disappear.
export function customerReleaseSql(event: "e" | "accepted" | "acceptance", movement: "sent" | "m", activeOnly: boolean) {
  return `(${movement}.source_document_type='NON_CONFORMITY' AND ${movement}.reason_code='SUBCONTRACT_CUSTOMER_CONCESSION'
    AND ${movement}.movement_type='OUT' AND ${event}.details->'quantity'=to_jsonb(${movement}.qty)
    AND ${event}.details->>'quarantineOutboundMovementId'=${movement}.id::text
    AND EXISTS (
      SELECT 1 FROM public.quality_derogation approval
      JOIN public.quality_derogation_consumption consumption ON consumption.derogation_id=approval.id
        AND consumption.qty=${movement}.qty AND consumption.release_decision_id::text=${event}.details->>'releaseDecisionId'
        AND consumption.quality_control_id::text=${event}.details->>'qualityControlId'
      JOIN public.quality_release_decision decision ON decision.id=consumption.release_decision_id
        AND decision.quality_control_id=consumption.quality_control_id AND decision.derogation_id=approval.id
        AND decision.qty=consumption.qty AND decision.object_type='LOT'
        AND decision.object_id::text=${event}.details->>'stockLotId'
      WHERE approval.id::text=${event}.details->>'derogationId' AND approval.derogation_type='CONCESSION'
        AND approval.non_conformity_id::text=${movement}.source_document_id AND approval.lot_id::text=${event}.details->>'quarantineLotId'
        AND ${activeOnly ? "approval.status='CONSUMED'" : "approval.status IN('CONSUMED','REVOKED')"}
        AND NULLIF(trim(approval.customer_agreement_reference),'') IS NOT NULL AND approval.approved_by<>approval.requested_by))`;
}

/** A disposition and its posted line must name the exact same lot. Joining
 * via the stock ID, not via a free-text document number, keeps replays unique.
 * Used by the dossier and the graph, including historical exits. */
export const NC_EXIT_JOINS = `
  JOIN public.non_conformity_dispositions disp ON disp.non_conformity_id=nc.id AND disp.qty>0
  JOIN public.stock_movements sent ON sent.id=disp.stock_movement_id AND sent.status='POSTED'
    AND sent.qty=disp.qty AND sent.source_document_type='NON_CONFORMITY'
  JOIN public.stock_movement_lines move ON move.movement_id=sent.id AND move.qty=disp.qty
    AND move.lot_id=nc.lot_id AND move.article_id=sent.article_id
    AND upper(trim(move.unite))=upper(trim(disp.unite))
  LEFT JOIN LATERAL (
    SELECT approval.id,approval.code,accepted.details->>'stockLotId' AS accepted_lot
    FROM public.reception_processing_events accepted
    JOIN public.quality_derogation approval ON approval.id::text=accepted.details->>'derogationId'
    WHERE accepted.receipt_line_id=nc.reception_ligne_id AND accepted.event_type='SUBCONTRACT_CUSTOMER_RELEASE'
      AND disp.disposition_type='USE_AS_IS' AND sent.source_document_id=nc.id::text
      AND accepted.details->>'quarantineLotId'=nc.lot_id::text
      AND ${customerReleaseSql("accepted","sent",false)}
    ORDER BY accepted.id LIMIT 1
  ) concession ON true`;

export const NC_EXIT_MATCH = `nc.status::text<>'CANCELLED'
  AND (${supplierDisposalSql("disp","sent")} OR concession.id IS NOT NULL)`;
