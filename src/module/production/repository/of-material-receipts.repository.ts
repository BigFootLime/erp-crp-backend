import type {PoolClient} from "pg";
import {HttpError} from "../../../utils/httpError";
import type {AuditContext} from "./production.repository";
import {repoCreateStockReservation} from "../../stock/repository/stock-reservation.repository";
import {preparationAudit} from "./production-preparation.repository";
import {quantity} from "../domain/of-material";
import {transferCustomerMaterialReceiptTx} from './customer-material-receipts.repository';
import {receivedAllocationQuantity} from '../domain/material-future-supply';
import {readMaterialReceipt, readMaterialReceiptAllocations, readMaterialReceiptTransferred} from "./of-material-receipt-capacity.repository";
import {assertMaterialReservationOriginTx} from './of-material-policy.repository';

/** The receipt owner calls this before locking stock. The planning lock serializes
 * coverage confirmation with a receipt; OF locks precede reservation/lot locks. */
export async function lockMaterialReceiptRecipientsTx(tx:PoolClient,lineId:string){
  const installed=(await tx.query("SELECT to_regclass('public.of_material_receipt_transfers') AS installed")).rows[0]?.installed;
  if(!installed)return false;
  await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
  await tx.query(`SELECT o.id FROM public.ordres_fabrication o WHERE o.id IN (
    SELECT b.besoin_of_id FROM public.commande_fournisseur_ligne_besoin b
    JOIN public.reception_fournisseur_lignes r ON r.commande_fournisseur_ligne_id=b.ligne_id
    WHERE r.id=$1::uuid AND NOT b.annule AND b.material_need_id IS NOT NULL
    UNION SELECT n.of_id FROM public.reception_fournisseur_lignes r JOIN public.of_customer_material_calls c ON c.id=r.customer_material_call_id
      JOIN public.of_material_needs n ON n.id=c.need_id WHERE r.id=$1::uuid
  ) ORDER BY o.id FOR UPDATE`,[lineId]);
  return true;
}

/** No new quantity register: every transfer links to one canonical reservation.
 * Quality liberation and the IN movement have already succeeded in this tx.
 * A later specification check can block execution, without losing the promise. */
export type MaterialReceiptBarSelection = {
  purchaseNeedId: string;
  ofId: number;
  needId: string;
  lotId: string;
  bars: Array<{ barId: string; expectedVersion: number; quantityMm: number }>;
};

export async function transferMaterialReceiptTx(
  tx: PoolClient, receiptId: string, audit: AuditContext, portionId?: string, selection?: MaterialReceiptBarSelection,
){
  const receipt = await readMaterialReceipt(tx, receiptId, portionId);
  if (!receipt?.line_id) return portionId || selection ? [] : transferCustomerMaterialReceiptTx(tx,receiptId,audit);
  if (selection && receipt.lot_id !== selection.lotId) return [];
  if(receipt.movement_status!=="POSTED")throw new HttpError(409,"MATERIAL_RECEIPT_NOT_POSTED","La mise en stock doit être comptabilisée avant l’affectation.");
  const allocations = await readMaterialReceiptAllocations(tx, receipt.line_id, true);
  // Each posted quantity occupies its own receipt interval. A later conforming
  // receipt cannot silently take the allocation of an earlier quarantined lot.
  const alreadyHere = await readMaterialReceiptTransferred(tx, receiptId, portionId);
  let remaining=quantity(receipt.qty-alreadyHere),earlier=0;
  const transfers:Array<{ofId:number;reservationId:string;quantity:number}>=[];
  for(const allocation of allocations){
    const entitlement=receivedAllocationQuantity(receipt.receipt_start,receipt.qty,allocation.receipt_offset??earlier,allocation.assigned);
    earlier=quantity(earlier+allocation.assigned);
    if(!allocation.material_need_id||allocation.kept_separate)continue;
    if (selection && (allocation.id !== selection.purchaseNeedId || Number(allocation.of_id) !== selection.ofId
      || allocation.material_need_id !== selection.needId)) continue;
    const here=(await tx.query(`SELECT COALESCE(sum(r.qty_reserved),0)::float8 AS qty FROM public.of_material_receipt_transfers t
      JOIN public.stock_reservations r ON r.id=t.reservation_id WHERE t.receipt_id=$1::uuid AND t.purchase_need_id=$2::uuid ${portionId ? "AND t.stock_portion_id=$3::uuid" : ""}`,portionId?[receiptId,allocation.id,portionId]:[receiptId,allocation.id])).rows[0].qty as number;
    const qty=quantity(Math.min(remaining,Math.max(0,entitlement-here),Math.max(0,allocation.assigned-allocation.transferred)));
    if(qty<=0)continue;
    if (selection && quantity(selection.bars.reduce((sum, bar) => sum + bar.quantityMm, 0)) !== qty)
      throw new HttpError(409, "OF_CUT_PLAN_RECEIPT_QUANTITY", `Sélectionnez ${qty} mm sur les barres de cette réception.`);
    if((allocation.article_id!==receipt.article_id && allocation.article_id!==receipt.source_article_id)||allocation.unit?.trim().toUpperCase()!==receipt.unite?.trim().toUpperCase())
      throw new HttpError(409,"MATERIAL_RECEIPT_UNIT_MISMATCH","L’article ou l’unité de réception diffère du besoin affecté. Corrigez la réception avant mise en stock.");
    if (!receipt.lot_id || !receipt.dst_magasin_id || !receipt.dst_emplacement_id)
      throw new HttpError(409, "MATERIAL_RECEIPT_LOCATION_MISSING", "Le lot ou l’emplacement de la réception n’est pas renseigné.");
    try{await assertMaterialReservationOriginTx(tx,Number(allocation.of_id),allocation.material_need_id,receipt.lot_id);}
    catch(error){
      if(!selection && error instanceof HttpError && error.code==='MATERIAL_OF_CLOSED'){
        await preparationAudit(tx,audit,Number(allocation.of_id),'production.of.material.receipt_of_closed',
          {receiptId,purchaseNeedId:allocation.id,lotId:receipt.lot_id,quantity:qty,statut:error.details.statut});
        continue;
      }
      if(!(error instanceof HttpError)||error.code!=='MATERIAL_LOT_LIMIT')throw error;
      await preparationAudit(tx,audit,Number(allocation.of_id),'production.of.material.receipt_origin_limit',
        {receiptId,purchaseNeedId:allocation.id,lotId:receipt.lot_id,quantity:qty,maximum:error.details});
      // Receive physical goods normally, but leave this portion unreserved.
      continue;
    }
    const result=await repoCreateStockReservation({article_id:receipt.article_id,magasin_id:receipt.dst_magasin_id,emplacement_id:Number(receipt.dst_emplacement_id),
      lot_id:receipt.lot_id,qty,...(selection ? {barAllocations:selection.bars} : {}),source:{source_type:"OF",of_id:Number(allocation.of_id)},reason:"Affectation de la réception au besoin matière déjà destinataire"},
      audit,`material-receipt:${receiptId}:${allocation.id}${portionId ? `:${portionId}` : ""}`,tx,allocation.material_need_id);
    if(portionId) await tx.query("INSERT INTO public.of_material_receipt_transfers(receipt_id,purchase_need_id,reservation_id,stock_portion_id) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid)",[receiptId,allocation.id,result.reservation.id,portionId]);
    else await tx.query("INSERT INTO public.of_material_receipt_transfers(receipt_id,purchase_need_id,reservation_id) VALUES($1::uuid,$2::uuid,$3::uuid)",[receiptId,allocation.id,result.reservation.id]);
    await preparationAudit(tx,audit,Number(allocation.of_id),"production.of.material.receipt_transferred",{receiptId,purchaseNeedId:allocation.id,reservationId:result.reservation.id,quantity:qty});
    transfers.push({ofId:Number(allocation.of_id),reservationId:result.reservation.id,quantity:qty});
    remaining=quantity(remaining-qty);
  }
  return transfers;
}
