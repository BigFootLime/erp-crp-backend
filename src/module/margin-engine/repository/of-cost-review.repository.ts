import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { ofReceiptStateSql } from "../../production/repository/of-flow.sql";

type Reader = Pick<PoolClient, "query">;
export type CostReviewConfirmation = { idempotency_key: string; expected_calculation_hash: string };

// Quantities, reconciliation markers and recorded hours belong to the same
// reading. Neither a stock valuation nor a period closing is performed here.
export const OF_REVIEW_SQL = `
  SELECT o.statut::text AS of_state, o.quantite_lancee::text AS launched_quantity,
    receipt.received_qty_ok::text, receipt.invalid_receipt_count,
    (SELECT COUNT(*)::int FROM public.production_pointages p
      WHERE p.of_id=o.id AND p.status='RUNNING') AS open_time_count,
    (SELECT COUNT(*)::int FROM public.of_operations op
      WHERE op.of_id=o.id AND op.temps_total_real IS DISTINCT FROM public.fn_production_operation_real_hours(op.id))
      + (SELECT COUNT(*)::int FROM public.production_pointages p
        LEFT JOIN public.production_activity_categories c ON c.code=p.activity_code
        WHERE p.of_id=o.id AND p.status='DONE' AND COALESCE(c.counts_operator_time,true)
          AND (p.duration_minutes IS NULL OR NOT EXISTS (
            SELECT 1 FROM public.of_operations op WHERE op.id=p.operation_id AND op.of_id=p.of_id
          ))) AS unreconciled_time_count,
    (SELECT COUNT(*)::int FROM public.of_receipts r JOIN public.stock_movements reversed
       ON reversed.reversal_of_id=r.stock_movement_id AND reversed.status='POSTED'
       WHERE r.of_id=o.id) AS reversed_receipt_count,
    (SELECT COUNT(*)::int FROM public.of_symmetric_split_members m
       JOIN public.of_symmetric_split_releases s ON s.split_id=m.split_id
       WHERE m.of_id=o.id AND m.member_role='COMMON') AS split_count
  FROM public.ordres_fabrication o
  CROSS JOIN LATERAL (${ofReceiptStateSql("o.id")}) receipt
  WHERE o.id=$1::bigint
`;

export async function readOfCostReview(db: Reader, ofId: string): Promise<Record<string, string | number | null>> {
  const result = await db.query<Record<string, string | number | null>>(OF_REVIEW_SQL, [ofId]);
  if (!result.rows[0]) throw new HttpError(404, "MARGIN_SCOPE_NOT_FOUND", "OF introuvable.");
  return result.rows[0];
}

export type StoredCostProof = {
  id: string; created_at: string; as_of: string; created_by: number;
  scope_type: string; scope_ref: string; basis: string;
  formula_version: string; calculation_hash: string;
};
export const COST_PROOF_COLUMNS = `id::text, created_at::text, as_of::text, created_by,
  scope_type, scope_ref, basis, formula_version, calculation_hash`;

// A v4 request UUID doubles as the immutable proof's unique id. A collision
// can only replay the same actor's identical preview on this OF.
export async function replayCostReview(db: Reader, ofId: string, actor: number, confirmation: CostReviewConfirmation) {
  const proof = (await db.query<StoredCostProof & { matches: boolean }>(`
    SELECT ${COST_PROOF_COLUMNS},
      (scope_type='OF' AND scope_ref=$2 AND basis='ACTUAL'
        AND created_by=$3 AND calculation_hash=$4) AS matches
    FROM public.margin_recalculations WHERE id=$1::uuid
  `, [confirmation.idempotency_key, ofId, actor, confirmation.expected_calculation_hash])).rows[0];
  if (!proof) return null;
  if (!proof.matches) throw new HttpError(409, "MARGIN_REVIEW_CONFLICT", "Ce relevé ne correspond pas à la demande. Actualisez le prix de revient.");
  const { matches: _matches, ...stored } = proof;
  return stored;
}

// Project only the saved facts needed for a review. Never join these
// historical results back to live operations or include the full inputs.
export async function listCostReviews(ofId: string, day?: string) {
  const result = await pool.query(`
    SELECT id::text, scope_type, scope_ref, basis, as_of::text, created_at::text,
      formula_version, calculation_hash,
      CASE WHEN result_snapshot #>> '{scope,type}'=scope_type
              AND result_snapshot #>> '{scope,ref}'=scope_ref
              AND result_snapshot->>'basis'=basis
              AND result_snapshot->>'calculation_hash'=calculation_hash
              AND result_snapshot->>'as_of'=as_of::text
              AND result_snapshot->>'currency'='EUR'
        THEN jsonb_build_object(
          'measurements',result_snapshot->'measurements',
          'reliability',result_snapshot->'reliability',
          'cost_total_ht',result_snapshot->'cost_total_ht',
          'partial_cost_total_ht',result_snapshot->'partial_cost_total_ht',
          'categories',(SELECT jsonb_agg(jsonb_build_object(
            'category',item->>'category','status',item->>'status','amount_ht',item->>'amount_ht',
            'has_amount',jsonb_path_exists(item,'$.inputs[*] ? (@.resolved_amount_ht.type() == "string")')))
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(result_snapshot->'components')='array'
              THEN result_snapshot->'components' ELSE '[]'::jsonb END) item)
        ) END AS review
    FROM public.margin_recalculations
    WHERE scope_type='OF' AND scope_ref=$1 AND basis='ACTUAL'
      AND ($2::date IS NULL OR as_of=$2::date)
    ORDER BY created_at DESC, id DESC LIMIT 100
  `, [ofId, day ?? null]);
  return result.rows;
}
