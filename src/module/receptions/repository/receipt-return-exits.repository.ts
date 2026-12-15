import type { PoolClient } from "pg"
import { SUBCONTRACT_CUSTOMER_RELEASE, SUBCONTRACT_QUARANTINE_STOCK } from "./receipt-subcontract-stock-evidence"

export type ReturnExit = {
  origin_id:string; issue_id:string; lot_id:string; movement_id:string
  quantity:number; for_next_operation:boolean
}

/** Read-only reconciliation. An approved disposition is not evidence that
 * anything left quarantine until its exact stock movement was posted. */
export async function readReturnExits(tx:Pick<PoolClient,"query">, lineId:string) {
  const result = await tx.query<ReturnExit>(`
    SELECT DISTINCT origin.id::text AS origin_id,origin.issue_event_id::text AS issue_id,
           nc.lot_id::text AS lot_id,sent.id::text AS movement_id,sent.qty::float8 AS quantity,
           coalesce(accepted.details->>'destination'='NEXT_OPERATION',false) AS for_next_operation
    FROM public.reception_processing_events q
    JOIN public.reception_fournisseur_lignes line ON line.id=q.receipt_line_id
      AND line.lot_id::text=q.details->>'sourceLotId'
    JOIN public.reception_subcontract_origins origin ON origin.receipt_line_id=line.id
      AND origin.id::text=q.details->>'originId' AND origin.issue_event_id::text=q.details->>'sourceIssueId'
    JOIN public.non_conformity nc ON nc.reception_ligne_id=line.id
      AND nc.id::text=q.details->>'nonConformityId' AND nc.lot_id::text=q.details->>'lotId'
      AND nc.status::text<>'CANCELLED'
    JOIN public.stock_movement_lines ml ON ml.lot_id=nc.lot_id AND ml.qty>0
    JOIN public.stock_movements sent ON sent.id=ml.movement_id AND sent.status='POSTED'
      AND sent.source_document_type='NON_CONFORMITY' AND sent.article_id=ml.article_id
      AND sent.qty=ml.qty AND upper(trim(ml.unite))=upper(trim(q.details->>'unit'))
    LEFT JOIN public.reception_processing_events accepted ON accepted.receipt_line_id=line.id
      AND accepted.event_type=$3 AND accepted.details->>'originId'=origin.id::text
      AND accepted.details->>'sourceIssueId'=origin.issue_event_id::text
      AND accepted.details->>'quarantineLotId'=nc.lot_id::text
      AND accepted.details->>'quarantineOutboundMovementId'=sent.id::text
      AND accepted.details->'quantity'=to_jsonb(sent.qty)
      AND sent.reason_code='SUBCONTRACT_CUSTOMER_CONCESSION' AND sent.movement_type='OUT'
      AND sent.source_document_id=nc.id::text
    WHERE q.receipt_line_id=$1::uuid AND q.event_type=$2 AND q.details->>'destination'='QUARANTINE'
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=sent.id AND rev.status='POSTED')
      AND (accepted.id IS NOT NULL OR (sent.source_document_id=nc.reference AND EXISTS(
        SELECT 1 FROM public.non_conformity_dispositions d
        WHERE d.non_conformity_id=nc.id AND d.stock_movement_id=sent.id AND d.qty=ml.qty
          AND upper(trim(d.unite))=upper(trim(ml.unite))
          AND ((d.disposition_type='RETURN_SUPPLIER' AND sent.movement_type='OUT' AND sent.reason_code='NC_RETURN_SUPPLIER')
            OR (d.disposition_type='SCRAP' AND sent.movement_type='SCRAP' AND sent.reason_code='NC_SCRAP')))))`,
    [lineId,SUBCONTRACT_QUARANTINE_STOCK,SUBCONTRACT_CUSTOMER_RELEASE])
  return result.rows
}

export function remainingIsolation(exits:ReturnExit[], originId:string, issueId:string, lotId:string | undefined, isolated:number) {
  const used = new Set<string>()
  let removed = 0
  let next = 0
  for (const exit of exits) {
    if (exit.origin_id !== originId || exit.issue_id !== issueId || exit.lot_id !== lotId ||
        used.has(exit.movement_id) || !(exit.quantity > 0)) continue
    used.add(exit.movement_id)
    removed += exit.quantity
    if (exit.for_next_operation) next += exit.quantity
  }
  return { remaining:Math.max(0,isolated-removed), next:Math.min(isolated,next) }
}
