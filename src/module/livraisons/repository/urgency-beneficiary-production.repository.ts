import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import type { AuditContext } from '../../production/repository/production.repository';
import { preparationAudit } from '../../production/repository/production-preparation.repository';
import { assertOfPrelaunchCancellationTx, releaseOfPurchaseAllocationsTx } from '../../production/repository/of-prelaunch-cancellation.repository';
import { repoReleaseUnconsumedStockReservationTx } from '../../stock/repository/stock-reservation.repository';

/** Called only after a physical transfer, under the withdrawal's planning and allocation locks.
 * The accepted AR stays unchanged. Only the redundant beneficiary's own slots can go. */
export async function cancelCoveredBeneficiaryProductionTx(
  tx: PoolClient, allocationId: number, requestId: string, audit: AuditContext,
) {
  const { rows } = await tx.query<{ id: string }>(`
    SELECT o.id::text FROM public.commande_ligne_affaire_allocation a
    JOIN public.commande_ligne l ON l.id=a.commande_ligne_id AND l.commande_id=a.commande_id
    JOIN public.ordres_fabrication o ON o.commande_id=a.commande_id AND o.commande_ligne_id=l.id
      AND o.article_id=l.article_id AND o.affaire_id IN (a.livraison_affaire_id,a.production_affaire_id)
    WHERE a.id=$1 AND a.qty_ordered>a.qty_delivered AND a.qty_to_produce=0
      AND a.qty_delivered+COALESCE((SELECT sum(r.qty_reserved-r.qty_consumed)
        FROM public.stock_reservations r WHERE r.commande_ligne_affaire_allocation_id=a.id
        AND r.status='ACTIVE' AND r.article_id=o.article_id AND r.livraison_affaire_id=a.livraison_affaire_id),0)>=a.qty_ordered
      AND o.parent_of_id IS NULL AND o.production_group_id IS NULL AND o.statut IN ('BROUILLON','PLANIFIE')
      AND NOT EXISTS (SELECT 1 FROM public.delivery_urgency_recoveries d WHERE d.recovery_of_id IN(o.id,o.root_of_id))
      AND NOT EXISTS (SELECT 1 FROM public.commande_ligne_affaire_allocation other
        WHERE other.commande_ligne_id=l.id AND other.id<>a.id
          AND o.affaire_id IN (other.livraison_affaire_id,other.production_affaire_id))
    ORDER BY o.id FOR UPDATE OF o NOWAIT`, [allocationId]);
  const cancelled: number[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    await tx.query('SELECT id FROM public.of_operations WHERE of_id=$1 ORDER BY id FOR UPDATE NOWAIT', [id]);
    try {
      await assertOfPrelaunchCancellationTx(tx, id, [id]);
    } catch (error) {
      // A pointage, a debit, a child or shared production must never be cancelled here.
      if (error instanceof HttpError && error.code === 'OF_CANCELLATION_COMMITMENTS') continue;
      throw error;
    }
    const events = (await tx.query<{id: string; exclusive: boolean}>(`
      SELECT e.id, e.status IN ('PLANNED','BLOCKED') AND (e.of_id IS NULL OR e.of_id=$1)
        AND (e.of_operation_id IS NULL OR op.of_id=$1) AS exclusive
      FROM public.planning_events e LEFT JOIN public.of_operations op ON op.id=e.of_operation_id
      WHERE (e.of_id=$1 OR op.of_id=$1) AND e.archived_at IS NULL AND e.status<>'CANCELLED'
      ORDER BY e.id FOR UPDATE OF e NOWAIT`, [id])).rows;
    if (events.some(e => !e.exclusive)) continue;
    const reservations = (await tx.query<{id: string; version: number; exclusive: boolean}>(`
      SELECT id, row_version AS version, qty_consumed=0 AND qty_prepared=0
        AND source_type='OF' AND source_id=$1::text AND (of_id IS NULL OR of_id=$1::bigint)
        AND commande_ligne_affaire_allocation_id IS NULL AS exclusive
      FROM public.stock_reservations WHERE (of_id=$1::bigint OR (source_type='OF' AND source_id=$1::text))
        AND (status='ACTIVE' OR qty_consumed>0) ORDER BY lot_id NULLS LAST,id FOR UPDATE NOWAIT`, [id])).rows;
    if (reservations.some(r => !r.exclusive)) continue;
    const shared = await tx.query(`SELECT 1 FROM public.commande_fournisseur_ligne_besoin
      WHERE NOT annule AND of_id IS NOT NULL AND besoin_of_id IS NOT NULL
        AND (of_id=$1)<>(besoin_of_id=$1) LIMIT 1`, [id]);
    if (shared.rows.length) continue;
    for (const r of reservations) {
      const released = await repoReleaseUnconsumedStockReservationTx(tx, r.id, {
        expected_version: Number(r.version), reason: 'OF couvert par un prélèvement urgent',
      }, audit, createHash('sha256').update(`urgency:${requestId}:${r.id}`).digest('hex'));
      if (!released) throw new HttpError(409, 'URGENCY_WITHDRAWAL_CHANGED', 'La réservation matière a changé.');
    }
    const purchases = await releaseOfPurchaseAllocationsTx(tx, id);
    await tx.query(`UPDATE public.planning_events SET status='CANCELLED',archived_at=now(),archived_by=$2,
      updated_at=now(),updated_by=$2 WHERE id=ANY($1::uuid[])`, [events.map(e => e.id), audit.user_id]);
    await tx.query(`UPDATE public.planning_tasks SET committed_start=NULL,committed_end=NULL,forecast_start=NULL,
      forecast_end=NULL,forecast_resource_ids=NULL,version=version+1,updated_at=clock_timestamp()
      WHERE draft_of_id=$1 OR operation_id IN (SELECT id FROM public.of_operations WHERE of_id=$1)`, [id]);
    await tx.query(`UPDATE public.of_component_requirements SET status='CANCELLED',updated_at=now()
      WHERE consuming_of_id=$1 AND status<>'CANCELLED'`, [id]);
    await tx.query(`UPDATE public.ordres_fabrication SET statut='ANNULE',date_lancement_prevue=NULL,
      date_fin_prevue=NULL,updated_by=$2,updated_at=now() WHERE id=$1`, [id, audit.user_id]);
    await preparationAudit(tx, audit, id, 'production.of.urgency-beneficiary.cancel', {
      request_id: requestId, allocation_id: allocationId, archived_events: events.map(e => e.id),
      released_reservations: reservations.map(r => r.id), released_purchases: purchases,
    });
    cancelled.push(id);
  }
  if (cancelled.length) await tx.query(`UPDATE public.planning_central_settings
    SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton`);
  return cancelled;
}
