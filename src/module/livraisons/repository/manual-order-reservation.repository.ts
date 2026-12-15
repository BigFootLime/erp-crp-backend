import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"

type DraftLot = {
  source: number | null
  batch: string | null
  article: string
  lot: string | null
  location: string | null
  quantity: number
}

function conflict(): never {
  throw new HttpError(409, "DELIVERY_STOCK_ALREADY_RESERVED",
    "Ce lot est déjà réservé pour cette affaire. Préparez le solde dans les affaires à livrer ou vérifiez le BL en cours.")
}

// A manual draft may reuse an unprepared order hold only in its entirety.
// Partial shipments stay in the cart, where the residual and scan are tracked.
// There is no write on draft entry. READY repeats the match inside the lock.
export async function matchManualOrderReservation(
  tx: PoolClient, input: DraftLot, prepare?: { allocationId: string; userId: number }
): Promise<string | null> {
  if (!input.source || !input.batch) return null
  const result = await tx.query<{ id: string; exact: boolean }>(
    `SELECT r.id::text, (
      r.article_id = $3::uuid AND r.lot_id IS NOT DISTINCT FROM $4::uuid AND r.location_id = $5::uuid
      AND r.commande_ligne_id = src.commande_ligne_id
      AND (r.livraison_affaire_id IS NULL OR r.livraison_affaire_id = src.livraison_affaire_id)
      AND (r.affaire_id IS NULL OR r.affaire_id = src.livraison_affaire_id)
      AND r.source_type = 'COMMANDE_LIGNE' AND r.bon_livraison_ligne_id IS NULL
      AND r.qty_consumed = 0 AND r.qty_prepared = 0 AND r.qty_reserved = $6::numeric
    ) AS exact
    FROM public.stock_reservations r
    JOIN public.commande_ligne_affaire_allocation src ON src.id = r.commande_ligne_affaire_allocation_id
    WHERE r.status = 'ACTIVE' AND r.commande_ligne_affaire_allocation_id = $1 AND r.stock_batch_id = $2::uuid
    ORDER BY r.id ${prepare ? "FOR UPDATE OF r" : ""}`,
    [input.source, input.batch, input.article, input.lot, input.location, input.quantity]
  )
  if (!result.rows.length) return null
  if (result.rows.length !== 1 || !result.rows[0]?.exact) return conflict()
  const id = result.rows[0].id
  if (!prepare) return id
  const updated = await tx.query(
    `UPDATE public.stock_reservations r
     SET qty_prepared = r.qty_reserved, updated_by = $2, updated_at = now(),
         version = r.version + 1, row_version = r.row_version + 1
     WHERE r.id = $1::uuid AND NOT EXISTS (
       SELECT 1 FROM public.bon_livraison_ligne_allocations a
       JOIN public.bon_livraison_ligne line ON line.id = a.bon_livraison_ligne_id
       JOIN public.bon_livraison bl ON bl.id = line.bon_livraison_id
       WHERE a.reservation_id = r.id AND bl.statut <> 'CANCELLED'
     )`, [id, prepare.userId]
  )
  if (updated.rowCount !== 1) return conflict()
  const bound = await tx.query(
    `UPDATE public.bon_livraison_ligne_allocations a
     SET reservation_id = $1::uuid, updated_by = $2, updated_at = now()
     FROM public.bon_livraison_ligne line
     JOIN public.commande_ligne_affaire_allocation src ON src.commande_ligne_id = line.commande_ligne_id
     WHERE a.id = $3::uuid AND a.bon_livraison_ligne_id = line.id AND a.reservation_id IS NULL
       AND src.id = a.commande_ligne_affaire_allocation_id AND src.id = $4`,
    [id, prepare.userId, prepare.allocationId, input.source]
  )
  if (bound.rowCount !== 1) return conflict()
  return id
}
