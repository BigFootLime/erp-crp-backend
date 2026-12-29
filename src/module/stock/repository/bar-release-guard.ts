import { assertNotIsolatedReturn } from "../../receptions/repository/subcontract-isolation.repository";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

// Take the same lot lock as a bar move before examining its current physical position.
export async function assertLotNotIsolated(tx: Pick<PoolClient, "query">, lotId: string) {
  await tx.query("SELECT id FROM public.lots WHERE id=$1 FOR UPDATE", [lotId]);
  const result = await tx.query(`SELECT 1 FROM public.stock_batches batch
    JOIN public.stock_levels s ON s.id=batch.stock_level_id
    JOIN public.emplacements e ON e.location_id=s.location_id AND e.location_type='QUARANTINE'
    JOIN public.stock_material_bars b ON b.stock_batch_id=batch.id AND b.retired_at IS NULL AND b.remaining_length_mm>0
    WHERE batch.lot_id=$1 LIMIT 1`, [lotId]);
  if (result.rows.length) throw new HttpError(409, "BAR_IN_PRISON",
    "Une barre est encore en Prison. Demandez au magasinier d’enregistrer sa sortie dans Stock, puis ouvrez le lot.");
  await assertNotIsolatedReturn(tx, lotId);
}

export async function currentBarControl(tx: Pick<PoolClient, "query">, lotId: string) {
  return (await tx.query<{ id: string; reference: string; requiresDecision: boolean }>(
    `SELECT c.id::text, c.reference, (c.status::text<>'VALIDATED' OR coalesce(c.qty_released,0)<=0) AS "requiresDecision"
     FROM public.quality_control c
     WHERE (c.lot_id=$1::uuid OR (c.source_type='LOT' AND c.source_id=$1::text))
       AND c.trigger_type IN ('RECEPTION','RECHECK') AND c.status::text<>'CANCELLED'
       AND EXISTS (SELECT 1 FROM public.stock_batches sb JOIN public.stock_material_bars b ON b.stock_batch_id=sb.id
         WHERE sb.lot_id=$1::uuid AND b.retired_at IS NULL AND b.remaining_length_mm>0)
     ORDER BY c.control_date DESC, c.id DESC LIMIT 1`, [lotId])).rows[0] ?? null;
}
