import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { qualitySha256 } from "../domain/quality-policy";
import type { ExecutionPreviewBodyDTO } from "../validators/quality-360.validators";

export type BarSample = { id: string; code: string; lengthMm: number };
type Query = Pick<PoolClient, "query">;

// Only physical, identified raw-material bars can change the sampling unit.
// Quantities in the decision, stock and reservation ledgers remain in millimetres.
export async function materialSamples(tx: Query, scope: Pick<ExecutionPreviewBodyDTO, "source_type" | "trigger" | "unite" | "lot_id" | "population">) {
  if (scope.source_type !== "LOT" || scope.trigger !== "RECHECK" || scope.unite.trim().toLowerCase() !== "mm" || !scope.lot_id) return;
  const { rows } = await tx.query<BarSample & { physical: number }>(`WITH positions AS (
      SELECT b.id, greatest(0,b.qty_total-b.qty_depreciated) AS physical
      FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id
      JOIN public.articles a ON a.id=s.article_id AND a.article_category='matiere'
      WHERE b.lot_id=$1)
    SELECT bar.id::text,bar.receipt_bar_code AS code,
      (bar.remaining_length_mm-bar.depreciated_length_mm)::float8 AS "lengthMm",
      (SELECT sum(physical)::float8 FROM positions) AS physical
    FROM positions p JOIN public.stock_material_bars bar ON bar.stock_batch_id=p.id
    WHERE bar.retired_at IS NULL AND bar.remaining_length_mm>bar.depreciated_length_mm
    ORDER BY bar.public_number,bar.id`, [scope.lot_id]);
  if (!rows.length) return;
  const total = rows.reduce((mm, bar) => mm + Math.round(bar.lengthMm * 1000), 0);
  if (total !== Math.round(rows[0].physical * 1000) || total !== Math.round(scope.population * 1000))
    throw new HttpError(409, "QUALITY_BAR_SCOPE_CHANGED",
      "Le recontrôle doit couvrir les barres du lot. Vérifiez le solde de " + rows[0].physical.toLocaleString("fr-FR") + " mm dans Stock avant de reprendre.");
  return rows.map(({id,code,lengthMm}) => ({id,code,lengthMm}));
}

export function frozenBars(snapshot: unknown): BarSample[] | undefined {
  if (!snapshot || typeof snapshot !== "object" || !("bar_samples" in snapshot) || !Array.isArray(snapshot.bar_samples)) return;
  return snapshot.bar_samples as BarSample[];
}

export async function assertBarScope(tx: Query, snapshot: unknown, lotId: string | null, population: number) {
  const bars = frozenBars(snapshot);
  if (!bars) return;
  await tx.query("SELECT id FROM public.lots WHERE id=$1 FOR UPDATE", [lotId]);
  const current = await materialSamples(tx, { source_type:"LOT", trigger:"RECHECK", lot_id:lotId, population, unite:"mm" });
  if (!current || qualitySha256(current) !== qualitySha256(bars))
    throw new HttpError(409,"QUALITY_BAR_SCOPE_CHANGED","Les barres du lot ont changé. Ouvrez un nouveau recontrôle avant toute libération.");
}
