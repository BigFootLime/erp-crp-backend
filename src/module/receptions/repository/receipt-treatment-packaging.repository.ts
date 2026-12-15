import type { PoolClient } from "pg"
import { readOfDeliveryAffairs } from "../../production/repository/of-document-commercial.repository"
import { packagingForOfSql, readPackagingPolicy } from "../../production/repository/receipt-packaging.repository"
import { readReceiptAssemblyTargets } from "../../production/repository/production-receipts.read-model.repository"
import { readSubcontractSuccessors } from "../../subcontract/subcontract-flow.service"
import { SUBCONTRACT_FINISHED_STOCK } from "./receipt-subcontract-stock-evidence"

type Db = Pick<PoolClient, "query">

/** No packing step on an intermediate return. Only final goods have stock labels. */
export async function treatmentBags(tx: Db, ofId: number, operationId: string) {
  const operation = (await tx.query<{policy:unknown}>(`
    SELECT ${packagingForOfSql("o")} AS policy FROM public.ordres_fabrication o
    WHERE o.id=$1 AND $2::uuid=(SELECT op.id FROM public.of_operations op
      WHERE op.of_id=o.id AND op.status::text<>'CANCELLED'
        AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
      ORDER BY op.phase DESC,op.id DESC LIMIT 1)`, [ofId,operationId])).rows[0]
  if (!operation || (await readSubcontractSuccessors(tx, operationId)).length) return undefined
  return {
    ofId, packaging_policy:readPackagingPolicy(operation.policy),
    delivery_affairs:(await readOfDeliveryAffairs(tx,ofId)).map(({affaire_id,reference,quantity,delivered_quantity,remaining_quantity,quantity_to_allocate})=>
      ({affaire_id,reference,quantity,delivered_quantity,remaining_quantity:quantity_to_allocate ?? remaining_quantity})),
    assembly_targets:(await readReceiptAssemblyTargets(tx,ofId)).map(({remaining_quantity})=>({remaining_quantity})),
  }
}

export async function latestTreatmentLabels(tx: Db, lineId: string) {
  return (await tx.query<{labels:unknown}>(`SELECT e.details->'labels' AS labels
    FROM public.reception_processing_events e
    JOIN public.of_receipts r ON r.id=(e.details->>'productionReceiptId')::uuid
    JOIN public.stock_movements m ON m.id=r.stock_movement_id AND m.status='POSTED'
    WHERE e.receipt_line_id=$1::uuid AND e.event_type=$2 AND e.details ? 'labels'
      AND e.details#>>'{labels,lotId}'=r.lot_id::text AND e.details#>>'{labels,movementId}'=r.stock_movement_id::text
    ORDER BY e.created_at DESC,e.id LIMIT 1`,[lineId,SUBCONTRACT_FINISHED_STOCK])).rows[0]?.labels
}
