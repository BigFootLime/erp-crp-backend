import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

/** Lock receipt before lot/control, like packing and receipt stock commands. */
export async function lockReceiptReleaseScope(
  tx: PoolClient,
  lineId: string | null,
) {
  if (!lineId) return null;
  const line = (
    await tx.query<{ id: string; quantity: number; unit: string | null }>(
      `SELECT l.id::text,(l.qty_received*COALESCE(l.stock_conversion_coef,1))::float8 AS quantity,
       CASE
         WHEN l.stock_conversion_coef>0 AND upper(trim(l.stock_unit))=upper(trim(a.unite)) THEN l.stock_unit
         WHEN (l.stock_conversion_coef IS NULL OR l.stock_conversion_coef=1)
           AND (l.stock_unit IS NULL OR upper(trim(l.stock_unit))=upper(trim(a.unite)))
           AND upper(trim(l.unite))=upper(trim(a.unite)) THEN a.unite
       END AS unit
     FROM public.reception_fournisseur_lignes l LEFT JOIN public.articles a ON a.id=l.article_id
     WHERE l.id=$1::uuid AND l.processing_policy='PIECES_CONTROLE_EMBALLAGE' FOR UPDATE OF l`,
      [lineId],
    )
  ).rows[0];
  return line ?? null;
}

export async function assertReceiptReleaseAvailable(
  tx: PoolClient,
  line: Awaited<ReturnType<typeof lockReceiptReleaseScope>>,
  released: number,
  unit: string,
) {
  if (!line) return;
  if (!line.unit?.trim() || unit.trim().toUpperCase() !== line.unit.trim().toUpperCase()) {
    throw new HttpError(409, "RECEIPT_RELEASE_UNIT_MISMATCH",
      "Vérifiez les unités de la réception et de l’article, puis la conversion vers le stock avant de valider le contrôle.");
  }
  // Pending dispositions already represent a physical return/scrap; closing the
  // NC is required for dossier closure, not for reserving this rejected quantity.
  const disposed = Number(
    (
      await tx.query<{ quantity: number }>(
        `SELECT COALESCE(sum(d.qty),0)::float8 AS quantity
     FROM public.non_conformity_dispositions d JOIN public.non_conformity nc ON nc.id=d.non_conformity_id
     WHERE (nc.reception_ligne_id=$1::uuid OR nc.control_id IN(SELECT id FROM public.quality_control WHERE reception_ligne_id=$1::uuid))
       AND nc.status::text<>'CANCELLED' AND d.disposition_type IN('SCRAP','RETURN_SUPPLIER') AND d.stock_movement_id IS NULL`,
        [line.id],
      )
    ).rows[0].quantity,
  );
  if (
    !Number.isFinite(released) || released < 0 || !Number.isFinite(line.quantity) ||
    !Number.isFinite(disposed) || released + disposed > line.quantity + 0.000001
  ) {
    throw new HttpError(
      409,
      "RECEIPT_RELEASE_DISPOSED_QUANTITY",
      "La libération ne peut pas reprendre les quantités déjà retournées ou rebutées.",
    );
  }
}
