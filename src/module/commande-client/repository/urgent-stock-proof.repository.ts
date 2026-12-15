import type { PoolClient } from "pg";
import { readOrderArCoverage } from "./commande-ar-readiness.repository";

/**
 * Automatic stock-only handover is restricted to the beneficiary of an
 * approved, posted withdrawal which actually cancelled production. Never
 * promote the donor, a mere request, a returned hold or an unrelated order.
 * Call under the command lock; no reads repair or send an acknowledgement.
 */
export async function readUrgentOrderStockProof(
  tx: Pick<PoolClient, "query">, orderId: number, withdrawalId?: string,
) {
  const eligible = (await tx.query<{ id: string }>(`
    SELECT c.id::text FROM public.commande_client c
    WHERE c.id=$1 AND c.order_type='FERME' AND c.client_id IS NOT NULL AND c.ar_sent_at IS NULL
      AND c.planning_validated_at IS NULL
      AND (SELECT h.nouveau_statut FROM public.commande_historique h
           WHERE h.commande_id=c.id ORDER BY h.date_action DESC,h.id DESC LIMIT 1)='ATTENTE_PLANNING'
      AND NOT EXISTS (SELECT 1 FROM public.ordres_fabrication o
        LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
        WHERE (o.commande_id=c.id OR l.commande_id=c.id) AND o.statut<>'ANNULE')
      AND NOT EXISTS (SELECT 1 FROM public.commande_ligne_affaire_allocation a WHERE a.commande_id=c.id
         AND (a.qty_to_produce>0 OR a.qty_delivered>0 OR a.qty_reserved<a.qty_ordered))
      AND NOT EXISTS (SELECT 1 FROM public.commande_client_workflow_checkpoint cp
         WHERE cp.commande_id=c.id AND cp.status='blocked')
      AND NOT EXISTS (SELECT 1 FROM public.commande_ar_log log WHERE log.commande_id=c.id)
      AND EXISTS (
        SELECT 1 FROM public.commande_ligne_affaire_allocation a
        JOIN public.delivery_urgency_requests req ON req.beneficiary_allocation_id=a.id
        WHERE a.commande_id=c.id AND req.status='WITHDRAWN' AND req.restitution_id IS NULL
          AND ($2::uuid IS NULL OR req.withdrawn_id=$2)
      )
    FOR UPDATE OF c
  `, [orderId, withdrawalId ?? null])).rows[0];
  if (!eligible) return null;
  const steps = (await tx.query<{ checkpoint_code: string; status: string }>(`
    SELECT checkpoint_code,status FROM public.commande_client_workflow_checkpoint
    WHERE commande_id=$1 AND checkpoint_code IN ('of_generation','planning_validation','ar_preparation','ar_sent')
    ORDER BY sort_order FOR UPDATE
  `, [orderId])).rows;
  const statuses = new Map(steps.map(row => [row.checkpoint_code, row.status]));
  if (statuses.get("of_generation") !== "done" || statuses.get("planning_validation") !== "active" ||
      statuses.get("ar_preparation") !== "pending" || statuses.get("ar_sent") !== "pending") return null;

  // Acquire the same rows the delivery/preparation paths could consume, then
  // re-evaluate line by line including any reconciled partial BL allocations.
  await tx.query(`SELECT r.id FROM public.stock_reservations r
    JOIN public.commande_ligne l ON l.id=r.commande_ligne_id
    WHERE l.commande_id=$1 AND r.status='ACTIVE' ORDER BY r.id FOR UPDATE OF r`, [orderId]);
  const proof = (await tx.query<{ withdrawal_id: string; reservation_id: string; cancelled_id: number }>(`
    SELECT w.id::text AS withdrawal_id, r.id::text AS reservation_id, cancelled.id::int AS cancelled_id
    FROM public.commande_ligne_affaire_allocation a
    JOIN public.commande_ligne line ON line.id=a.commande_ligne_id AND line.commande_id=a.commande_id
    JOIN public.delivery_urgency_requests req ON req.beneficiary_allocation_id=a.id
    JOIN public.delivery_urgency_withdrawals w ON w.id=req.withdrawn_id
      AND w.request_id=req.id AND w.approval_id=req.approved_id
    JOIN public.delivery_urgency_transfers transfer ON transfer.withdrawal_id=w.id
    JOIN public.stock_reservations r ON r.id=transfer.beneficiary_reservation_id
      AND r.commande_ligne_id=line.id AND r.commande_ligne_affaire_allocation_id=a.id
      AND r.livraison_affaire_id=a.livraison_affaire_id AND r.status='ACTIVE'
      AND r.qty_reserved-r.qty_consumed>=transfer.quantity AND transfer.quantity>0
      AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
    JOIN public.ordres_fabrication cancelled ON cancelled.commande_ligne_id=line.id AND cancelled.statut='ANNULE'
      AND w.response->'cancelled_beneficiary_of_ids' @> jsonb_build_array(cancelled.id)
    WHERE a.commande_id=$1 AND req.status='WITHDRAWN' AND req.restitution_id IS NULL
      AND ($2::uuid IS NULL OR w.id=$2) ORDER BY w.id,r.id,cancelled.id
  `, [orderId, withdrawalId ?? null])).rows;
  if (!proof.length) return null;
  const cover = await readOrderArCoverage(tx, orderId);
  if (!cover?.complete || cover.has_of || cover.amounts_valid !== true || Number(cover.missing_blanks) !== 0) return null;
  return {
    withdrawal_ids: [...new Set(proof.map(r => r.withdrawal_id))],
    reservation_ids: [...new Set(proof.map(r => r.reservation_id))],
    cancelled_of_ids: [...new Set(proof.map(r => r.cancelled_id))],
  };
}
