import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

type PositionRequest = {
  lotId: string;
  qty: number;
  operation: "TRANSFER" | "WITHDRAW";
  stockBatchId?: string | null;
};

type Release = { target: { qty_released: number; qty_consumed: number }; already_committed_qty: number };

// Use the same placement ceiling for a transfer, an unreserved issue and a new hold.
// The caller has either locked the lot or opened a read-only preview snapshot.
export async function assertCustomerReturnPosition(
  tx: Pick<PoolClient, "query">, move: PositionRequest, quality: Release,
) {
  // For a reservation or an OUT, resolve the real batch. For transfer and OUT previews
  // the source emplacement has already been resolved and checked as quarantine.
  if (move.stockBatchId !== undefined) {
    const source = (await tx.query<{ location_type: string }>(`
      SELECT e.location_type FROM public.stock_batches b
      JOIN public.stock_levels s ON s.id=b.stock_level_id
      JOIN public.emplacements e ON e.location_id=s.location_id
      WHERE b.id=$1::uuid AND b.lot_id=$2::uuid`, [move.stockBatchId, move.lotId])).rows;
    if (source.length !== 1 || !source[0]?.location_type)
      throw new HttpError(409, "CUSTOMER_RETURN_POSITION_UNKNOWN", "Impossible de vérifier l’emplacement du retour.");
    if (source[0].location_type !== "QUARANTINE" && source[0].location_type !== "SCRAP") return;
  }
  const { rows } = await tx.query<{ outside: string }>(`
    WITH holds AS (
      SELECT stock_batch_id, SUM(GREATEST(0,qty_reserved-qty_consumed)) AS qty
      FROM public.stock_reservations
      WHERE lot_id=$1::uuid AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>now())
      GROUP BY stock_batch_id
    )
    SELECT COALESCE(SUM(GREATEST(0,b.qty_total-LEAST(b.qty_reserved,COALESCE(h.qty,0)))),0)::text AS outside
    FROM public.stock_batches b
    JOIN public.stock_levels s ON s.id=b.stock_level_id
    LEFT JOIN holds h ON h.stock_batch_id=b.id
    WHERE b.lot_id=$1::uuid AND b.qty_total>0 AND NOT EXISTS (
      SELECT 1 FROM public.emplacements e WHERE e.location_id=s.location_id AND e.location_type IN ('QUARANTINE','SCRAP')
    )`, [move.lotId]);
  const outside = Number(rows[0]?.outside);
  const { qty_released, qty_consumed } = quality.target;
  const remaining = qty_released - qty_consumed - quality.already_committed_qty - outside;
  if (!Number.isFinite(remaining) || outside < 0)
    throw new HttpError(409, "CUSTOMER_RETURN_POSITION_UNKNOWN", "Impossible de vérifier la quantité du retour hors quarantaine.");
  const allowed = Math.max(0, Number(remaining.toFixed(9)));
  if (move.qty > allowed + 1e-9) {
    const transfer = move.operation === "TRANSFER";
    const what = transfer ? "transférable hors quarantaine" : "disponible sur cet emplacement de quarantaine";
    throw new HttpError(409, transfer ? "CUSTOMER_RETURN_TRANSFER_LIMIT" : "CUSTOMER_RETURN_QUARANTINE_LIMIT",
      `Retour client · quantité ${what} limitée à ${allowed.toLocaleString("fr-FR", { maximumFractionDigits: 9 })}. Conservez le solde en quarantaine.`,
      { qty_requested: move.qty, qty_allowed: allowed, qty_released, qty_consumed,
        qty_committed: quality.already_committed_qty, qty_outside_unreserved: outside });
  }
}
