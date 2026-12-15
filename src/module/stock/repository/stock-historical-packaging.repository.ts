import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { canonicalizeStockUnitCode } from "../../../shared/stock-unit";
import { HttpError } from "../../../utils/httpError";
import { historicalFinishedPackagingSchema, historicalPackagingProposal } from "../domain/historical-finished-packaging";
import { normalizedArticleCategorySql } from "./stock-article-lifecycle.repository";

type Db = Pick<PoolClient, "query">;

/** Suggest only from the effective published revision. A workshop rule on
 * its last packing phase precedes the default, as on a new OF. No writes. */
export async function readHistoricalPackagingProposal(articleId: string, quantity: number) {
  const row = (await pool.query<{ unit: string | null; version_id: string | null; policy: unknown }>(`
    SELECT a.unite AS unit, v.id::text AS version_id,
      COALESCE((
        SELECT settings.settings->'packaging_policy'
        FROM public.gammes g
        JOIN public.pieces_techniques_operations op ON op.gamme_id=g.id
        JOIN public.workshop_operation_settings settings ON settings.piece_operation_id=op.id
        WHERE g.piece_technique_version_id=v.id AND g.is_current AND g.statut='APPLICABLE'
          AND op.piece_technique_id=a.piece_technique_id AND op.type_operation='EMBALLAGE'
          AND settings.settings ? 'packaging_policy'
        ORDER BY op.phase DESC NULLS LAST, op.id DESC LIMIT 1
      ), v.packaging_policy) AS policy
    FROM public.articles a
    LEFT JOIN LATERAL (
      SELECT pv.id, pv.packaging_policy
      FROM public.piece_technique_versions pv
      WHERE pv.piece_technique_id=a.piece_technique_id AND pv.statut='APPLICABLE'
        AND (pv.date_effet IS NULL OR pv.date_effet<=CURRENT_DATE)
      ORDER BY pv.date_effet DESC NULLS LAST, pv.version_interne DESC NULLS LAST, pv.created_at DESC, pv.id DESC
      LIMIT 1
    ) v ON true
    WHERE a.id=$1::uuid AND a.is_active AND a.stock_managed
      AND ${normalizedArticleCategorySql("a.article_category::text")}='fabrique'`, [articleId])).rows[0];
  if (!row) throw new HttpError(404, "PF_ARTICLE_NOT_FOUND", "Article fini actif introuvable.");
  if ((canonicalizeStockUnitCode(row.unit) ?? "u") !== "u")
    throw new HttpError(422, "PF_BAG_UNIT_REQUIRED", "Le conditionnement en sachets exige un article géré en pièces.");
  return historicalPackagingProposal(quantity, row.version_id, row.policy);
}

/** Only an immutable successful opening command can attest the original
 * bag contents. Never derive them from today's balance or current PT. */
export async function readHistoricalPackagingTx(tx: Db, lotId: string) {
  const { rows } = await tx.query<{ proof: unknown; historicalLot?: string; affair?: string; stockDate?: string; mpReference?:string; trReference?:string; clientNumber?:string }>(`
    SELECT c.result_payload->'finished_packaging' AS proof,
      c.request_payload#>>'{historical_import,historical_lot_reference}' AS "historicalLot",
      c.request_payload#>>'{historical_import,client_number}' AS "clientNumber",
      (SELECT string_agg(ref,' · ' ORDER BY i) FROM jsonb_array_elements_text(c.request_payload#>'{historical_import,of_affaire_refs}') WITH ORDINALITY AS refs(ref,i)) AS affair,
      (SELECT string_agg(ref,', ' ORDER BY i) FROM jsonb_array_elements_text(c.request_payload#>'{historical_import,mp_lot_refs}') WITH ORDINALITY AS refs(ref,i)) AS "mpReference",
      (SELECT string_agg(ref,', ' ORDER BY i) FROM jsonb_array_elements_text(c.request_payload#>'{historical_import,traitement_lot_refs}') WITH ORDINALITY AS refs(ref,i)) AS "trReference",
      to_char(m.posted_at AT TIME ZONE 'Europe/Paris','DD/MM/YYYY') AS "stockDate"
    FROM public.stock_movement_lines ml
    JOIN public.lots l ON l.id=ml.lot_id AND l.article_id=ml.article_id
    JOIN public.stock_movements m ON m.id=ml.movement_id AND m.article_id=ml.article_id AND m.qty=ml.qty
    JOIN public.stock_command_receipts c ON c.resource_type='stock_movement' AND c.resource_id=m.id::text
      AND c.command_type='MOVEMENT_CREATE' AND c.actor_user_id=m.created_by AND c.correlation_id=m.correlation_id
    WHERE ml.lot_id=$1::uuid AND ml.line_no=1 AND l.source_scope='OLD'
      AND m.source_document_type='CERP_HISTORICAL_OPENING' AND m.reason_code='HISTORICAL_OPENING'
      AND m.movement_type='IN' AND m.status='POSTED'
      AND c.request_payload#>>'{historical_import,kind}'='PF'
      AND c.result_payload->>'movement_id'=m.id::text AND c.result_payload->>'article_id'=ml.article_id::text
      AND c.result_payload->>'lot_id'=ml.lot_id::text AND c.result_payload->>'lot_code'=l.lot_code
      AND c.result_payload#>'{finished_packaging,quantity}'=to_jsonb(ml.qty)
      AND c.result_payload#>'{finished_packaging,portions}'=c.request_payload#>'{historical_import,finished_bags}'
      AND (c.result_payload#>>'{finished_packaging,technical_version_id}') IS NOT DISTINCT FROM l.piece_technique_version_id::text
    LIMIT 2`, [lotId]);
  if (!rows.length) return undefined;
  const parsed = historicalFinishedPackagingSchema.safeParse(rows[0].proof);
  if (rows.length !== 1 || !parsed.success) throw new HttpError(409, "PF_BAG_EVIDENCE_INVALID",
    "Les sachets de la reprise historique ne peuvent pas être identifiés de façon fiable.");
  const {historicalLot, affair, stockDate, mpReference, trReference, clientNumber} = rows[0];
  return { ...parsed.data, ...(stockDate && {stockDate}), ...(historicalLot && {historicalLot}),
    ...(affair && {affair}), ...(mpReference && {mpReference}), ...(trReference && {trReference}), ...(clientNumber && {clientNumber}) };
}
