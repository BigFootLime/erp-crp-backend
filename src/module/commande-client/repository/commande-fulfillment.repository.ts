import { orderExecutionIds } from "./commande-client-execution.sql";
import type { PoolClient } from "pg";

import { HttpError } from "../../../utils/httpError";
import { repoEnsureCommandeWorkflowStatus } from "./commande-client.repository";
import { reconcileCommandeProductionMilestonesInTransaction } from "./commande-production-milestone.repository";
import { reconcileCommandeQualityMilestoneInTransaction } from "./commande-quality-milestone.repository";
import { assertCommandeQualityReleased, loadCommandeFulfillmentState } from "./commande-fulfillment-guards.repository";

export {
  assertCommandeFullyInvoiced,
  assertCommandeFullyShipped,
  assertCommandeHasActiveOf,
  assertCommandeHasPreparedDelivery,
  assertCommandeProductionCompleted,
  assertCommandeProductionStarted,
  assertCommandeQualityReleased,
} from "./commande-fulfillment-guards.repository";

type Queryable = Pick<PoolClient, "query">;

async function orderIdsForShipment(tx: Queryable, deliveryId:string) {
  return tx.query<{ commande_id: number }>(
    `SELECT DISTINCT COALESCE(order_line.commande_id, delivery.commande_id)::int AS commande_id
     FROM public.bon_livraison delivery
     LEFT JOIN public.bon_livraison_ligne delivery_line ON delivery_line.bon_livraison_id = delivery.id
     LEFT JOIN public.commande_ligne order_line ON order_line.id = delivery_line.commande_ligne_id
     WHERE delivery.id = $1::uuid
       AND COALESCE(order_line.commande_id, delivery.commande_id) IS NOT NULL
     ORDER BY commande_id`,
    [deliveryId]
  );
}
async function hasUrgentTransfer(tx: Queryable,commandeId:number,pendingDeliveryId?:string) {
    const urgent = await tx.query(
      `SELECT 1 FROM public.bon_livraison_ligne_allocations item
       JOIN public.bon_livraison_ligne line ON line.id = item.bon_livraison_ligne_id
       JOIN public.bon_livraison bl ON bl.id = line.bon_livraison_id
       JOIN public.commande_ligne_affaire_allocation allocation ON allocation.id = item.commande_ligne_affaire_allocation_id
       JOIN public.delivery_urgency_transfers transfer ON transfer.beneficiary_reservation_id = item.reservation_id
       JOIN public.delivery_urgency_requests request ON request.withdrawn_id = transfer.withdrawal_id
         AND request.beneficiary_allocation_id = allocation.id
       WHERE allocation.commande_id = $1 AND request.status = 'WITHDRAWN'
         AND ((bl.statut IN ('SHIPPED','DELIVERED') AND item.qty_consumed > 0)
          ${pendingDeliveryId ? "OR (bl.id=$2::uuid AND bl.statut='READY' AND item.quantite>0)" : ""})
         AND NOT EXISTS (SELECT 1 FROM public.commande_client_workflow_checkpoint
           WHERE commande_id = $1 AND status = 'blocked')
       LIMIT 1`, pendingDeliveryId ? [commandeId,pendingDeliveryId] : [commandeId],
    );
    return urgent.rows.length>0;
}

/** Model just the lines from the READY delivery being inspected. Another
 * prepared delivery is not a shipment. Preserve the special urgent-stock
 * transition and the normal release check, without posting any milestone. */
export async function readFinalShipmentBlockers(tx: Queryable, deliveryId: string) {
  const blockers: Array<{ code: string; message: string; of_id?: number }> = [];
  const orders = await orderIdsForShipment(tx,deliveryId);
  for (const {commande_id: orderId} of orders.rows) {
    const status = (await tx.query<{ nouveau_statut:string }>(
      `SELECT nouveau_statut FROM public.commande_historique WHERE commande_id = $1
       ORDER BY date_action DESC,id DESC LIMIT 1`, [orderId])).rows[0]?.nouveau_statut;
    if (!status || !["AR_ENVOYE","EN_PRODUCTION","PRODUCTION_TERMINEE","CONTROLE_QUALITE"].includes(status)) continue;
    const state = await loadCommandeFulfillmentState(tx, orderId, deliveryId);
    if (!state.fully_shipped) continue;
    if ((status==="AR_ENVOYE" || status==="EN_PRODUCTION") &&
        await hasUrgentTransfer(tx,orderId,deliveryId)) continue;
    const remaining = await tx.query<{id:number; numero:string}>(`
      SELECT id::int,numero FROM public.ordres_fabrication
      WHERE id IN (${orderExecutionIds}) AND statut::text NOT IN ('TERMINE','CLOTURE')
      ORDER BY id`,[orderId]);
    if (remaining.rows.length) {
      for (const of of remaining.rows) if (!blockers.some(item=>item.of_id===of.id)) {
        blockers.push({code:"PRODUCTION_NOT_COMPLETE",of_id:of.id,
          message:`Ce départ solde la commande. Terminez l’OF ${of.numero} avant de confirmer l’expédition.`});
      }
      continue;
    }
    try {
      await assertCommandeQualityReleased(tx, orderId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "QUALITY_RELEASE_REQUIRED") throw error;
      blockers.push({code:error.code,message:error.message});
    }
  }
  return blockers;
}

/** Reconcile every order represented by the BL, including grouped deliveries. */
export async function syncCommandesAfterShipment(
  tx: Queryable,
  deliveryId: string,
  userId: number
): Promise<void> {
  const orders = await orderIdsForShipment(tx,deliveryId);
  // Stable order matches invoice synchronization and serializes partial shipments.
  for (const row of orders.rows) {
    await syncCommandeAfterShipment(tx, Number(row.commande_id), userId);
  }
}

export async function syncCommandeAfterShipment(
  tx: Queryable,
  commandeId: number,
  userId: number
): Promise<{ advanced: boolean; status: string | null }> {
  // Fulfillment callers lock their BL/facture first, then this command row.
  // Keeping that order identical across shipment and invoice paths prevents
  // deadlocks. The command lock serializes aggregate reads so two concurrent
  // partial documents cannot both miss the other's just-committed completion.
  const header = await tx.query<{ order_type: string | null }>(
    `SELECT order_type FROM public.commande_client WHERE id = $1 FOR UPDATE`,
    [commandeId]
  );
  const state = await loadCommandeFulfillmentState(tx, commandeId);
  if (!state.fully_shipped) return { advanced: false, status: null };

  // Older subcontract returns could finish the OF without advancing its order.
  // Replay only milestones proven by all active OFs and the quality checkpoints.
  const last = await tx.query<{ nouveau_statut: string }>(
    `SELECT nouveau_statut FROM public.commande_historique WHERE commande_id = $1
     ORDER BY date_action DESC, id DESC LIMIT 1`, [commandeId],
  );
  const previous = last.rows[0]?.nouveau_statut;
  if (previous === "AR_ENVOYE" || previous === "EN_PRODUCTION") {
    // After a full shipment, a withdrawn reservation is proof that the order
    // was served from stock even though its original OF is still open.
    if (await hasUrgentTransfer(tx,commandeId)) {
      await repoEnsureCommandeWorkflowStatus({
        tx, commande_id: commandeId, nouveau_statut: "PRET_LIVRAISON", cause: "urgent_stock_shipment",
        commentaire: "Commande couverte par le stock après prélèvement urgent et AR envoyé",
        user_id: userId,
      });
      await tx.query(
        `UPDATE public.commande_client_workflow_checkpoint
         SET status = 'skipped', completed_at = now(), completed_by = $2, updated_at = now(),
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"synchronized_from":"urgent_stock_shipment"}'::jsonb
         WHERE commande_id = $1 AND status IN ('pending','active')
           AND checkpoint_code IN ('production_launch','production_completion','quality_control')`,
        [commandeId, userId],
      );
    } else {
      await reconcileCommandeProductionMilestonesInTransaction({
        client: tx, actorUserId: userId, orderIds: [commandeId],
      });
    }
  }
  if (previous === "PRODUCTION_TERMINEE" || previous === "CONTROLE_QUALITE") {
    // Older conforming receipts can already cover the order while its quality checkpoint is still active.
    await reconcileCommandeQualityMilestoneInTransaction(tx, commandeId, userId);
  }
  const transition = await repoEnsureCommandeWorkflowStatus({
    tx,
    commande_id: commandeId,
    nouveau_statut: "LIVRE",
    cause: "shipment_sync",
    commentaire: "Statut synchronisé automatiquement après sortie de stock complète et expédition du BL",
    user_id: userId,
  });
  if (!transition.changed) return { advanced: false, status: transition.nouveau_statut };

  const current = header.rows[0] ?? null;
  if (!current) return { advanced: false, status: null };

  const internalOrder = String(current.order_type ?? "").toUpperCase() === "INTERNE";
  await tx.query(
    `
      UPDATE public.commande_client_workflow_checkpoint
      SET
        status = CASE
          WHEN checkpoint_code = 'delivery' THEN 'done'
          WHEN checkpoint_code = 'invoicing' THEN $2
          WHEN checkpoint_code = 'archive' AND $2 = 'skipped' THEN 'active'
          ELSE status
        END,
        completed_at = CASE
          WHEN checkpoint_code = 'delivery' THEN COALESCE(completed_at, now())
          WHEN checkpoint_code = 'invoicing' AND $2 = 'skipped' THEN COALESCE(completed_at, now())
          ELSE completed_at
        END,
        completed_by = CASE
          WHEN checkpoint_code = 'delivery' THEN COALESCE(completed_by, $3)
          WHEN checkpoint_code = 'invoicing' AND $2 = 'skipped' THEN COALESCE(completed_by, $3)
          ELSE completed_by
        END,
        metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
        updated_at = now()
      WHERE commande_id = $1
        AND checkpoint_code IN ('delivery', 'invoicing', 'archive')
    `,
    [
      commandeId,
      internalOrder ? "skipped" : "active",
      userId,
      JSON.stringify({ synchronized_from: "delivery_shipped" }),
    ]
  );
  return { advanced: transition.changed, status: transition.nouveau_statut };
}

export async function syncCommandeAfterInvoiceIssue(
  tx: Queryable,
  commandeId: number,
  userId: number
): Promise<{ advanced: boolean; status: string | null }> {
  const header = await tx.query<{ order_type: string | null }>(
    `SELECT order_type FROM public.commande_client WHERE id = $1 FOR UPDATE`,
    [commandeId]
  );
  if (String(header.rows[0]?.order_type ?? "").toUpperCase() === "INTERNE") {
    throw new HttpError(409, "INTERNAL_ORDER_NOT_BILLABLE", "Une commande interne ne peut pas être facturée.");
  }
  const state = await loadCommandeFulfillmentState(tx, commandeId);
  if (!state.fully_invoiced) return { advanced: false, status: null };

  // Older shipment paths could omit LIVRE. Reconcile the evidenced delivery
  // through the same guarded transition before invoicing; never skip earlier gates.
  await syncCommandeAfterShipment(tx, commandeId, userId);

  const transition = await repoEnsureCommandeWorkflowStatus({
    tx,
    commande_id: commandeId,
    nouveau_statut: "FACTURE",
    cause: "invoice_sync",
    commentaire: "Statut synchronisé automatiquement après émission complète de la facture",
    user_id: userId,
  });
  if (!transition.changed) return { advanced: false, status: transition.nouveau_statut };
  await tx.query(
    `
      UPDATE public.commande_client_workflow_checkpoint
      SET
        status = CASE
          WHEN checkpoint_code = 'invoicing' THEN 'done'
          WHEN checkpoint_code = 'archive' THEN 'active'
          ELSE status
        END,
        completed_at = CASE
          WHEN checkpoint_code = 'invoicing' THEN COALESCE(completed_at, now())
          WHEN checkpoint_code = 'archive' THEN NULL
          ELSE completed_at
        END,
        completed_by = CASE
          WHEN checkpoint_code = 'invoicing' THEN COALESCE(completed_by, $2)
          WHEN checkpoint_code = 'archive' THEN NULL
          ELSE completed_by
        END,
        metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb,
        updated_at = now()
      WHERE commande_id = $1
        AND checkpoint_code IN ('invoicing', 'archive')
    `,
    [commandeId, userId, JSON.stringify({ synchronized_from: "invoice_issued" })]
  );
  return { advanced: transition.changed, status: transition.nouveau_statut };
}

export async function listIssuedInvoiceCommandeIds(
  tx: Queryable,
  factureId: number
): Promise<number[]> {
  const result = await tx.query<{ commande_id: number }>(
    `
      SELECT DISTINCT COALESCE(order_line.commande_id, delivery.commande_id)::int AS commande_id
      FROM public.facture_source_allocations source
      JOIN public.bon_livraison_ligne delivery_line
        ON source.source_type = 'DELIVERY_LINE'
       AND source.source_line_id = delivery_line.id::text
      JOIN public.bon_livraison delivery
        ON delivery.id = delivery_line.bon_livraison_id
      LEFT JOIN public.commande_ligne order_line ON order_line.id = delivery_line.commande_ligne_id
      JOIN public.commande_client commande
        ON commande.id = COALESCE(order_line.commande_id, delivery.commande_id)
      WHERE source.facture_id = $1
        AND source.allocation_status = 'CONSUMED'
        AND COALESCE(order_line.commande_id, delivery.commande_id) IS NOT NULL
        AND upper(COALESCE(commande.order_type, '')) <> 'INTERNE'
      ORDER BY commande_id
    `,
    [factureId]
  );
  return result.rows.map((row) => Number(row.commande_id)).filter(Number.isInteger);
}
