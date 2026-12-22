import type { PoolClient } from "pg"
import { RETURN_AWARE_STOCK_SQL } from "../../stock/repository/customer-return-availability.sql"

// Family membership comes from the explicit roots, never a similar description.
// Keep this outside the frozen preparation hash so opening the page cannot invalidate a signed OF.
export async function readIndexStock(tx: Pick<PoolClient, "query">, pieceId: string, versionId: string | null) {
  const versions = await tx.query(`
    WITH target AS (
      SELECT p.id, p.root_piece_technique_id, p.client_id, p.commercial_scope,
        a.root_article_id, v.id AS version_id, v.indice, v.created_at
      FROM public.pieces_techniques p
      LEFT JOIN public.articles a ON a.id=p.article_id
      LEFT JOIN public.piece_technique_versions v ON v.piece_technique_id=p.id AND v.id=$2
      WHERE p.id=$1 AND p.deleted_at IS NULL
    ), family AS (
      SELECT a.id AS article_id, a.code, p.id AS piece_id, v.id AS version_id,
        COALESCE(NULLIF(v.indice_externe_original,''),v.indice) AS indice, v.plan_version,
        v.statut::text AS status, v.created_at, v.version_interne,
        upper(trim(v.indice))=upper(trim(t.indice)) AS same_index,
        EXISTS(SELECT FROM public.v_technical_stock_compatibility_832 c WHERE c.stock_version_id=v.id AND c.target_version_id=t.version_id) AS compatible
      FROM target t
      JOIN public.pieces_techniques p ON p.client_id IS NOT DISTINCT FROM t.client_id AND p.commercial_scope=t.commercial_scope
      JOIN public.articles a ON a.id=p.article_id AND a.piece_technique_id=p.id AND a.article_category='fabrique'
      JOIN public.piece_technique_versions v ON v.piece_technique_id=p.id
      WHERE p.deleted_at IS NULL AND t.version_id IS NOT NULL AND (v.created_at,v.id)<(t.created_at,t.version_id)
        AND (p.id=t.id OR p.root_piece_technique_id=t.root_piece_technique_id OR a.root_article_id=t.root_article_id)
    )
    SELECT f.*, COALESCE(stock.lots,'[]'::jsonb) AS lots
    FROM family f
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'id', l.id, 'code', l.lot_code, 'batch_id', a.stock_batch_id, 'level_id', a.stock_level_id,
        'scope', CASE WHEN l.origin_stock_scope='OLD' THEN 'OLD' ELSE COALESCE(l.source_scope,l.stock_scope,'NEW') END,
        'quantity', a.qty_total, 'available', a.qty_available, 'reserved', a.qty_reserved,
        'state', l.lot_status, 'mp', l.mp_reference, 'treatment', l.tr_reference,
        'refs', (SELECT jsonb_agg(jsonb_build_object('type',r.reference_type,'value',r.reference_value)
              ORDER BY r.reference_type,r.reference_value) FROM public.stock_lot_trace_references r WHERE r.lot_id=l.id),
        'orders', (SELECT array_agg(DISTINCT o.numero ORDER BY o.numero) FROM public.of_output_lots ol
              JOIN public.ordres_fabrication o ON o.id=ol.of_id WHERE ol.lot_id=l.id)
      ) ORDER BY l.lot_code,a.stock_level_id,a.stock_batch_id) AS lots
      FROM public.lots l JOIN ${RETURN_AWARE_STOCK_SQL} a ON a.lot_id=l.id AND a.article_id=l.article_id
      WHERE l.article_id=f.article_id AND l.piece_technique_version_id=f.version_id AND a.managed_in_stock AND a.qty_total>0
    ) stock ON true
    ORDER BY f.created_at DESC,f.version_id`, [pieceId, versionId])
  return versions.rows
}
