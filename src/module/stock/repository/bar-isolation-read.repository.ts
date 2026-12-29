import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { currentBarControl } from "./bar-release-guard";

export type BarPosition = {
  id: string; version: number; batchId: string; code: string; lengthMm: number; depreciatedMm: number;
  magasinId: string; sourceId: number; source: string; inPrison: boolean; canLeave: boolean;
  quarantine: { id: string; version: number; reason: string } | null;
  holds: Array<{ id: string; version: number; reservedMm: number; ofId: number; ofNumber: string; releasable: boolean }>;
};
type ReadTx = Pick<PoolClient, "query">;

export async function isolationPositions(tx: ReadTx, lotId: string, barId?: string) {
  return (await tx.query<BarPosition>(`SELECT bar.id::text, bar.row_version::int AS version, b.id::text AS "batchId",
      bar.receipt_bar_code AS code,
      bar.remaining_length_mm::float8 AS "lengthMm", bar.depreciated_length_mm::float8 AS "depreciatedMm",
      m.id::text AS "magasinId", e.id::int AS "sourceId", m.code||' · '||e.code AS source,
      e.location_type='QUARANTINE' AS "inPrison",
      (m.is_active AND e.is_active AND e.allow_outbound AND NOT e.is_scrap AND upper(trim(e.code))<>'Q-RETOURS'
        AND e.location_type IN ('STORAGE','PRODUCTION','QUARANTINE')) AS "canLeave",
      (SELECT jsonb_build_object('id',r.id,'version',r.row_version,'reason',r.reason)
         FROM public.stock_reservations r JOIN public.stock_material_bar_reservations h ON h.reservation_id=r.id
         WHERE h.bar_id=bar.id AND r.source_type='BAR_QUARANTINE' AND r.source_id=bar.id::text
           AND r.status='ACTIVE' AND h.remaining_length_mm=bar.remaining_length_mm
           AND r.stock_batch_id=b.id AND r.lot_id=l.id AND r.qty_consumed=0 AND r.qty_reserved=h.remaining_length_mm
         LIMIT 1) AS quarantine,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id,'version',r.row_version,'reservedMm',h.remaining_length_mm,
        'ofId',r.of_id,'ofNumber',o.numero,'releasable',(
          r.source_type='OF' AND r.of_id IS NOT NULL AND r.status='ACTIVE' AND r.lot_id=l.id AND r.stock_batch_id=b.id
          AND r.qty_consumed=0 AND r.qty_prepared=0 AND r.qty_reserved=h.remaining_length_mm
          AND NOT EXISTS (SELECT 1 FROM public.stock_material_bar_reservations other
            WHERE other.reservation_id=r.id AND other.bar_id<>bar.id AND other.remaining_length_mm>0))))
        FROM public.stock_material_bar_reservations h JOIN public.stock_reservations r ON r.id=h.reservation_id
        LEFT JOIN public.ordres_fabrication o ON o.id=r.of_id
        WHERE h.bar_id=bar.id AND h.remaining_length_mm>0 AND r.source_type IS DISTINCT FROM 'BAR_QUARANTINE'),'[]'::jsonb) AS holds
    FROM public.lots l JOIN public.stock_batches b ON b.lot_id=l.id
    JOIN public.stock_material_bars bar ON bar.stock_batch_id=b.id AND bar.retired_at IS NULL AND bar.remaining_length_mm>0
    JOIN public.stock_levels s ON s.id=b.stock_level_id AND s.article_id=l.article_id
    JOIN public.articles a ON a.id=s.article_id AND a.article_category='matiere' AND lower(trim(a.unite))='mm'
    JOIN public.emplacements e ON e.location_id=s.location_id
    JOIN public.magasins m ON m.id=e.magasin_id AND m.stock_scope=l.stock_scope
    WHERE l.id=$1 AND ($2::uuid IS NULL OR bar.id=$2::uuid)
    ORDER BY "inPrison" DESC,bar.public_number`, [lotId, barId ?? null])).rows;
}

export async function isolationDestinations(tx: ReadTx, magasins: string[], id?: number) {
  return (await tx.query<{ id: number; magasinId: string; label: string; prison: boolean }>(
    `SELECT e.id::int,m.id::text AS "magasinId",m.code||' · '||e.code AS label,(e.location_type='QUARANTINE') AS prison
     FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
     WHERE m.id=ANY($1::uuid[]) AND ($2::int IS NULL OR e.id=$2) AND m.is_active AND e.is_active
       AND NOT e.is_scrap AND e.allow_inbound AND e.allow_outbound
       AND e.location_type IN ('STORAGE','QUARANTINE') AND upper(trim(e.code))<>'Q-RETOURS'
     ORDER BY m.code,e.code ${id ? "FOR SHARE OF m,e" : ""}`, [magasins, id ?? null])).rows;
}

export async function readBarIsolation(lotId: string) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const lot = (await tx.query<{ status: string; version: string }>(
      'SELECT lot_status AS status,updated_at::text AS version FROM public.lots WHERE id=$1', [lotId])).rows[0];
    if (!lot) throw new HttpError(404, "LOT_NOT_FOUND", "Lot introuvable. Actualisez la liste des lots.");
    const bars = await isolationPositions(tx, lotId);
    const destinations = bars.length && (lot.status !== "LIBERE" || bars.some(bar => bar.quarantine))
      ? await isolationDestinations(tx, [...new Set(bars.map(b => b.magasinId))]) : [];
    const control = bars.length ? await currentBarControl(tx, lotId) : null;
    const history = (await tx.query(`SELECT e.id,e.event_type AS type,e.created_at AS "at",
      coalesce(nullif(trim(concat_ws(' ',u.name,u.surname)),''), u.username) AS actor,
      e.new_values->>'reason' AS reason,e.new_values->>'lot_status' AS status,
      e.new_values->>'barCode' AS code,e.new_values->>'barId' AS "barId",e.new_values->>'movementNo' AS "movementNo",
      e.old_values->>'location' AS origin,e.new_values->>'location' AS destination,e.new_values->>'ofNumber' AS "ofNumber"
      FROM public.stock_lot_event_log e JOIN public.users u ON u.id=e.actor_user_id
      WHERE e.lot_id=$1 AND e.event_type IN ('BAR_ISOLATED','BAR_RESTORED','BAR_HELD','BAR_RELEASED','QUALITY_STATUS_CHANGED','QUALITY_MATERIAL_DECIDED')
      ORDER BY e.created_at DESC,e.id DESC LIMIT 50`, [lotId])).rows;
    await tx.query("COMMIT");
    return { lot, bars, destinations, control, history };
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}
