import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import type { BarReturnCommand } from "../validators/material-bars.validators";
import { readMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import {
  beginStockCommand, completeStockCommand, ensureStockBatchId, ensureStockLevel,
  getEmplacementMapping, repoCreateMovement, repoPostMovement, resolveUnitIdForArticle, type AuditContext,
} from "./stock-movement-core.repository";

async function lookup(tx: Pick<PoolClient, "query">, code: string) {
  const { rows } = await tx.query<{
    barId: string; batchId: string; expectedVersion: number; lengthMm: number;
    articleId: string; articleCode: string; lotId: string; lotCode: string;
    magasinId: string; sourceId: number; source: string; scope: string; available: boolean;
  }>(`SELECT bar.id::text AS "barId", b.id::text AS "batchId", bar.row_version AS "expectedVersion",
      bar.remaining_length_mm::float8 AS "lengthMm", a.id::text AS "articleId", a.code AS "articleCode",
      l.id::text AS "lotId", l.lot_code AS "lotCode", m.id::text AS "magasinId", m.stock_scope AS scope,
      e.id::int AS "sourceId", m.code||' · '||e.code AS source,
      l.lot_status='LIBERE' AND bar.remaining_length_mm>0 AND bar.depreciated_length_mm=0
        AND NOT EXISTS (SELECT 1 FROM public.stock_material_bar_reservations r
          WHERE r.bar_id=bar.id AND r.remaining_length_mm>0) AS available
    FROM public.stock_material_bars bar
    JOIN public.stock_batches b ON b.id=bar.stock_batch_id
    JOIN public.stock_levels s ON s.id=b.stock_level_id
    JOIN public.articles a ON a.id=s.article_id AND a.article_category='matiere' AND lower(trim(a.unite))='mm'
    JOIN public.lots l ON l.id=b.lot_id AND l.article_id=a.id
    JOIN public.emplacements e ON e.location_id=s.location_id AND e.is_active AND e.allow_outbound
    JOIN public.magasins m ON m.id=e.magasin_id AND m.is_active AND m.stock_scope=l.stock_scope
    WHERE bar.retired_at IS NULL AND (bar.receipt_bar_code=$1 OR
      (bar.receipt_bar_code IS NULL AND bar.public_number=substring($1 from '^BAR-([0-9]{6,18})$')::bigint))
      AND e.location_type IN ('PRODUCTION','STORAGE') AND NOT e.is_scrap LIMIT 2`, [code]);
  if (rows.length !== 1) throw new HttpError(404, "BAR_NOT_FOUND", "Vérifiez le code de la barre et son emplacement.");
  if (!rows[0].available) throw new HttpError(409, "BAR_NOT_AVAILABLE", "Barre réservée, épuisée ou bloquée par la qualité.");
  return rows[0];
}

export async function findReturnBar(code: string) {
  const { barId, batchId, expectedVersion, lengthMm, articleCode, lotCode, source, sourceId } = await lookup(pool, code);
  return { barId, batchId, expectedVersion, lengthMm, articleCode, lotCode, source, sourceId };
}

// A remainder is already included in the physical balance after cutting.
// Transfer its full current length, keeping the bar identity and lot unchanged.
export async function postBarReturn(body: BarReturnCommand, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const key = "bar-return:" + body.idempotencyKey;
    const command = await beginStockCommand(tx, { audit, idempotency_key: key,
      command_type: "MOVEMENT_POST", request_payload: { barReturn: body } });
    if (command.existing) return { ...command.existing.result_payload, replayed: true };
    const source = await lookup(tx, body.code);
    if (source.barId !== body.barId || source.expectedVersion !== body.expectedVersion ||
        source.batchId !== body.batchId || source.lengthMm !== body.measuredMm)
      throw new HttpError(409, "BAR_CHANGED", "Mesure ou position différente. Relisez la barre avant le retour.");
    const dst = (await tx.query<{ magasin: string }>(`SELECT m.id::text AS magasin
      FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
      WHERE e.id=$1 AND e.location_type='STORAGE' AND NOT e.is_scrap AND m.stock_scope=$2
      FOR SHARE OF e,m`, [body.destinationId, source.scope])).rows[0];
    if (!dst || body.destinationId === source.sourceId)
      throw new HttpError(422, "BAR_DESTINATION", "Choisissez un autre emplacement de stockage dans la même base matière.");
    const target = await getEmplacementMapping(tx, dst.magasin, body.destinationId, "dst");
    const level = await ensureStockLevel(tx, { article_id: source.articleId, actor_user_id: audit.user_id,
      unit_id: await resolveUnitIdForArticle(tx, source.articleId, "mm"),
      warehouse_id: target.warehouse_id, location_id: target.location_id });
    const batch = await ensureStockBatchId(tx, { stock_level_id: level, lot_id: source.lotId });
    const from = await readMaterialBarInventoryTx(tx, source.batchId);
    const to = await readMaterialBarInventoryTx(tx, batch);
    const draft = await repoCreateMovement({
      movement_type: "TRANSFER", reason_code: "RETOUR_MATIERE", notes: "Retour de barre " + body.code,
      idempotency_key: key + ":create", lines: [{ article_id: source.articleId, lot_id: source.lotId,
        qty: body.measuredMm, unite: "mm", src_magasin_id: source.magasinId, src_emplacement_id: source.sourceId,
        dst_magasin_id: dst.magasin, dst_emplacement_id: body.destinationId }],
    }, audit, { client: tx });
    const posted = await repoPostMovement(draft.movement.id, { material_bars: {
      kind: "TRANSFER", expectedVersion: from.version, expectedDestinationVersion: to.version,
      bars: [{ barId: body.barId, expectedVersion: body.expectedVersion }],
    } }, audit, key + ":post", tx);
    if (posted?.movement.status !== "POSTED") throw new HttpError(409, "BAR_NOT_POSTED", "Retour non enregistré.");
    const result = { movementId: posted.movement.id, movementNo: posted.movement.movement_no };
    await completeStockCommand(tx, { audit, command, command_type: "MOVEMENT_POST",
      resource_type: "stock_movement", resource_id: result.movementId, result_payload: result });
    return { ...result, replayed: false };
  });
}
