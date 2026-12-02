import type { PoolClient } from "pg";
import { receivedAllocationQuantity } from "../domain/material-future-supply";
import { quantity } from "../domain/of-material";
import { readMaterialReceipt, readMaterialReceiptAllocations, readMaterialReceiptTransferred } from "./of-material-receipt-capacity.repository";

type PostedCutReceipt = {
  lotId: string;
  receiptId: string;
  portionId: string | null;
  purchaseNeedId: string;
};

/** Expose only lots from a posted receipt of the actual order allocation.
 * The transfer writer still rechecks the entitlement and lot under lock. */
export async function readPostedCutReceipts(tx: Pick<PoolClient, "query">, purchaseNeedIds: string[]) {
  if (!purchaseNeedIds.length) return [];
  const { rows } = await tx.query<PostedCutReceipt>(`
    SELECT COALESCE(portion.stock_lot_id, line.lot_id)::text AS "lotId",
      receipt.id::text AS "receiptId", portion.id::text AS "portionId",
      allocation.id::text AS "purchaseNeedId"
    FROM public.commande_fournisseur_ligne_besoin allocation
    JOIN public.reception_fournisseur_lignes line ON line.commande_fournisseur_ligne_id=allocation.ligne_id
    JOIN public.reception_fournisseur_stock_receipts receipt ON receipt.reception_line_id=line.id
    JOIN public.stock_movements movement ON movement.id=receipt.stock_movement_id AND movement.status='POSTED'
    LEFT JOIN public.reception_stock_portions portion ON portion.receipt_line_id=line.id AND portion.stock_movement_id=movement.id
    WHERE allocation.id=ANY($1::uuid[]) AND NOT allocation.annule
      AND COALESCE(portion.stock_lot_id, line.lot_id) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.of_material_receipt_transfers transfer
         WHERE transfer.receipt_id=receipt.id AND transfer.purchase_need_id=allocation.id
           AND transfer.stock_portion_id IS NOT DISTINCT FROM portion.id
      )
    ORDER BY movement.created_at,receipt.id,portion.id,allocation.id`, [purchaseNeedIds]);
  const allocationCache = new Map<string, Awaited<ReturnType<typeof readMaterialReceiptAllocations>>>();
  const eligible: Array<PostedCutReceipt & { quantityMm: number }> = [];
  for (const candidate of rows) {
    const portionId = candidate.portionId ?? undefined;
    const receipt = await readMaterialReceipt(tx, candidate.receiptId, portionId);
    if (!receipt?.line_id || !receipt.dst_magasin_id || !receipt.dst_emplacement_id || receipt.movement_status !== "POSTED" || receipt.lot_id !== candidate.lotId) continue;
    let allocations = allocationCache.get(receipt.line_id);
    if (!allocations) {
      allocations = await readMaterialReceiptAllocations(tx, receipt.line_id, false);
      allocationCache.set(receipt.line_id, allocations);
    }
    const index = allocations.findIndex(row => row.id === candidate.purchaseNeedId);
    const allocation = allocations[index];
    if (!allocation?.material_need_id || allocation.kept_separate || allocation.unit?.trim().toUpperCase() !== "MM"
      || receipt.unite?.trim().toUpperCase() !== "MM"
      || (allocation.article_id !== receipt.article_id && allocation.article_id !== receipt.source_article_id)) continue;
    const offset = allocation.receipt_offset ?? quantity(allocations.slice(0, index).reduce((sum, row) => sum + row.assigned, 0));
    const entitlement = receivedAllocationQuantity(receipt.receipt_start, receipt.qty, offset, allocation.assigned);
    if (entitlement <= 0) continue;
    const transferred = await readMaterialReceiptTransferred(tx, candidate.receiptId, portionId);
    const quantityMm = quantity(Math.min(receipt.qty - transferred, entitlement, allocation.assigned - allocation.transferred));
    if (quantityMm > 0) eligible.push({ ...candidate, quantityMm });
  }
  // One choice must correspond to one recorded receipt portion. An ambiguous
  // historical lot can still be resolved in the receipt/quality workflow.
  return eligible;
}
