import type { PoolClient } from "pg"
import { readOfDeliveryAffairs } from "../../production/repository/of-document-commercial.repository"
import { packagingForOfSql, readPackagingPolicy } from "../../production/repository/receipt-packaging.repository"
import { readReceiptAssemblyTargets } from "../../production/repository/production-receipts.read-model.repository"
import { readSubcontractSuccessors } from "../../subcontract/subcontract-flow.service"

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
