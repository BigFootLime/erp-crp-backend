import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { repoReleaseUnconsumedStockReservationTx } from "../../stock/repository/stock-reservation.repository";
import type { AuditContext } from "./production.repository";

type Db = Pick<PoolClient, "query">;
type Commitments = { started: boolean; stock: boolean; planning: boolean; grouped: boolean; children: boolean };

/** The OF is locked. The stock command locks each lot before its reservation and checks the version again. */
export async function releaseOfCancellationCommitmentsTx(tx: PoolClient, ofId: number, prelaunch: boolean, audit: AuditContext) {
  if (prelaunch) await assertOfPrelaunchCancellationTx(tx, ofId);
  const { rows } = await tx.query<{ id: string; version: number; exclusive: boolean; used: boolean }>(`
    SELECT r.id::text, r.row_version::int AS version, r.qty_consumed>0 OR r.qty_prepared>0 AS used,
      r.source_type='OF' AND r.source_id=$1::text AND (r.of_id IS NULL OR r.of_id=$1::bigint)
      AND r.commande_ligne_affaire_allocation_id IS NULL AND r.of_component_requirement_id IS NULL
      AND ((n.need_kind='MATIERE' AND n.of_id=$1::bigint) OR (r.material_need_id IS NULL AND m.article_id IS NOT NULL))
      AND NOT EXISTS(SELECT 1 FROM public.of_customer_material_receipt_transfers t WHERE t.reservation_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_material_holds h WHERE h.producer_reservation_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_material_transfers t WHERE t.reservation_id=r.id) AS exclusive
    FROM public.stock_reservations r
    LEFT JOIN public.of_material_needs n ON n.id=r.material_need_id
    LEFT JOIN public.articles_matiere m ON m.article_id=r.article_id
    WHERE (r.of_id=$1::bigint OR (r.source_type='OF' AND r.source_id=$1::text)) AND r.status='ACTIVE'
      AND ($2::boolean OR n.need_kind='MATIERE' OR (r.material_need_id IS NULL AND m.article_id IS NOT NULL))
    ORDER BY r.lot_id NULLS LAST,r.id`, [ofId, prelaunch]);
  if (rows.some(row => row.used))
    throw new HttpError(409, "OF_CANCELLATION_COMMITMENTS", "Une réservation est déjà préparée ou partiellement consommée. Vérifiez les sorties de stock avant d’annuler l’OF.");
  if (rows.some(row => !row.exclusive))
    throw new HttpError(409, "OF_CANCELLATION_COMMITMENTS", "Une réservation liée à un autre engagement nécessite une vérification dans le stock avant d’annuler l’OF.");
  for (const row of rows) {
    const key = createHash("sha256").update(`of-cancel:${ofId}:${row.id}:${row.version}`).digest("hex");
    const released = await repoReleaseUnconsumedStockReservationTx(tx, row.id, {
      expected_version: row.version, reason: "Annulation de l’OF",
    }, audit, key);
    if (!released) throw new HttpError(409, "OF_RESERVATION_CHANGED", "Une réservation a changé. Rechargez l’OF avant de réessayer.");
  }
  return { reservationIds: rows.map(row => row.id), allocations: prelaunch ? await releaseOfPurchaseAllocationsTx(tx, ofId) : [] };
}

export async function assertOfPrelaunchCancellationTx(tx: Db, ofId: number, cancellingOfIds: number[] | null = null) {
  const state = (await tx.query<Commitments>(`
    SELECT
      EXISTS(SELECT 1 FROM public.ordres_fabrication o WHERE o.id=$1 AND
        (o.date_lancement_reelle IS NOT NULL OR o.quantite_bonne>0 OR o.quantite_rebut>0
          OR ($2::bigint[] IS NOT NULL AND o.date_fin_reelle IS NOT NULL)))
      OR EXISTS(SELECT 1 FROM public.of_operations op WHERE op.of_id=$1 AND
        ((op.status::text NOT IN ('TODO','READY','BLOCKED') AND (op.status::text<>'CANCELLED' OR $2::bigint[] IS NULL))
          OR ($2::bigint[] IS NOT NULL AND (op.started_at IS NOT NULL OR op.ended_at IS NOT NULL))))
      OR EXISTS(SELECT 1 FROM public.of_time_logs log JOIN public.of_operations op ON op.id=log.of_operation_id WHERE op.of_id=$1)
      OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d JOIN public.of_operations op ON op.id=d.operation_id WHERE op.of_id=$1)
      OR ($2::bigint[] IS NOT NULL AND (
        EXISTS(SELECT 1 FROM public.production_pointages p WHERE p.of_id=$1)
        OR EXISTS(SELECT 1 FROM public.subcontract_work_packages p JOIN public.of_operations op ON op.id=p.of_operation_id WHERE op.of_id=$1)
        OR EXISTS(SELECT 1 FROM public.of_receipts r WHERE r.of_id=$1)))
      OR EXISTS(SELECT 1 FROM public.stock_movements m WHERE m.source_document_type='OF_INDEX_REWORK'
        AND m.source_document_id=$1::bigint::text AND m.status='POSTED')
      OR EXISTS(SELECT 1 FROM public.production_material_debits d WHERE d.of_id=$1) AS started,
      EXISTS(SELECT 1 FROM public.stock_reservations r WHERE
        (r.of_id=$1 OR (r.source_type='OF' AND r.source_id=$1::text)) AND
        (r.status='CONSUMED' OR r.qty_consumed>0)) AS stock,
      EXISTS(SELECT 1 FROM public.planning_events e WHERE
        (e.of_id=$1 OR e.of_operation_id IN(SELECT id FROM public.of_operations WHERE of_id=$1))
        AND e.archived_at IS NULL AND e.status<>'CANCELLED') AS planning,
      EXISTS(SELECT 1 FROM public.production_consolidation_allocations a WHERE a.source_of_id=$1 AND a.state='ACTIVE')
      OR EXISTS(SELECT 1 FROM public.production_consolidations c WHERE c.producer_of_id=$1) AS grouped,
      EXISTS(SELECT 1 FROM public.ordres_fabrication child WHERE child.parent_of_id=$1 AND child.statut::text<>'ANNULE'
        AND NOT (child.id=ANY(COALESCE($2::bigint[],ARRAY[]::bigint[])))) AS children
  `, [ofId, cancellingOfIds])).rows[0];
  if (!state || [state.started, state.stock, state.planning, state.grouped, state.children].some(value => typeof value !== "boolean"))
    throw new HttpError(409, "OF_CANCELLATION_CHECK_UNAVAILABLE", "Les engagements de cet OF doivent être vérifiés avant son annulation.");
  const blockers = [state.started && "Fabrication ou pointage déjà enregistré", !cancellingOfIds && state.stock && "Matière déjà consommée",
    !cancellingOfIds && state.planning && "Créneaux à retirer du planning", state.grouped && "Regroupement à traiter", state.children && "Sous-OF actifs à traiter"].filter(Boolean);
  if (blockers.length) throw new HttpError(409, "OF_CANCELLATION_COMMITMENTS", blockers.join(". ") + ".", { of_id: ofId, blockers });
}

export async function releaseOfPurchaseAllocationsTx(tx: Db, ofId: number) {
  const allocations = (await tx.query<{ id: string; purchase_order_id: string; quantity: number }>(`
    SELECT b.id::text, l.commande_id::text AS purchase_order_id, b.quantite_couverte::float8 AS quantity
    FROM public.commande_fournisseur_ligne_besoin b JOIN public.commande_fournisseur_ligne l ON l.id=b.ligne_id
    WHERE (b.besoin_of_id=$1 OR b.of_id=$1) AND NOT b.annule ORDER BY b.id FOR UPDATE OF b
  `, [ofId])).rows;
  if (allocations.length) {
    await tx.query(`UPDATE public.commande_fournisseur_ligne_besoin
      SET annule=true WHERE id=ANY($1::uuid[]) AND NOT annule`, [allocations.map(allocation => allocation.id)]);
  }
  // Prices, ordered/received quantities, offsets, receipts, lots and documents stay intact.
  return allocations;
}
