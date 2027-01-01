import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

/**
 * A direct issue charged a finite quality release when posted. Undo only
 * that charge, under the same transaction as the full inverse movement.
 * The immutable command receipt must identify the posting and the server
 * decision recorded in that transaction must agree on lot and quantity.
 * Never infer a control from the current lot or from the client's input.
 */
export async function restoreDirectIssueRelease(tx: Pick<PoolClient, "query">, inverseId: string) {
  const proofs = await tx.query<{ control_id: string; lot_id: string; quantity: string }>(`
    SELECT decision.gate #>> '{evidence,control_ids,0}' AS control_id,
      b.lot_id::text AS lot_id, original.qty::text AS quantity
    FROM public.stock_movements inverse
    JOIN public.stock_movements original ON original.id=inverse.reversal_of_id
      AND original.status='POSTED' AND original.movement_type='OUT'
      AND original.article_id=inverse.article_id AND original.stock_batch_id=inverse.stock_batch_id
      AND original.qty=inverse.qty AND original.qty>0
      AND original.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'
    JOIN public.stock_batches b ON b.id=original.stock_batch_id
    JOIN public.stock_command_receipts r ON r.resource_id=original.id::text
      AND r.resource_type='stock_movement' AND r.command_type='MOVEMENT_POST'
      AND r.correlation_id=original.correlation_id AND r.actor_user_id=original.posted_by
    JOIN public.erp_audit_logs log ON log.entity_type='stock_movements' AND log.entity_id=original.id::text
      AND log.action='stock.movements.post' AND log.user_id=original.posted_by
      AND log.created_at=original.posted_at AND log.details->>'consumed_reservation_id' IS NULL
    CROSS JOIN LATERAL (SELECT log.details #> '{quality_gates,0}' AS gate) decision
    WHERE inverse.id=$1::uuid AND inverse.status='DRAFT' AND inverse.movement_type='IN'
      AND inverse.source_document_type='STOCK_COMPENSATION' AND inverse.source_document_id=original.id::text
      AND log.details #> '{quality_gates,1}' IS NULL
      AND decision.gate #>> '{target,object_id}'=b.lot_id::text
      AND decision.gate #> '{target,qty_requested}'=to_jsonb(original.qty)
      AND decision.gate #>> '{evidence,control_ids,0}' IS NOT NULL
      AND decision.gate #>> '{evidence,receipt_portion_ids,0}' IS NULL
      AND decision.gate #>> '{evidence,subcontract_return_line_ids,0}' IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.stock_reservations res WHERE res.consumed_stock_movement_id=original.id)
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements prev WHERE prev.reversal_of_id=original.id AND prev.status='POSTED')
  `, [inverseId]);
  if (!proofs.rows.length) return null;
  if (proofs.rows.length !== 1) throw new HttpError(409, "STOCK_RELEASE_AMBIGUOUS",
    "Plusieurs décisions correspondent à la sortie. Faites vérifier le lot avant de recommencer.");
  const proof = proofs.rows[0];
  const result = await tx.query(`
    UPDATE public.quality_control SET qty_consumed=qty_consumed-$3::numeric, updated_at=now()
    WHERE id=$1::uuid AND lot_id=$2::uuid AND qty_consumed >= $3::numeric
    RETURNING id
  `, [proof.control_id, proof.lot_id, proof.quantity]);
  if (result.rows.length !== 1) throw new HttpError(409, "STOCK_RELEASE_CHANGED",
    "La consommation du contrôle a changé. Vérifiez le lot puis relancez la correction.");
  return proof;
}
