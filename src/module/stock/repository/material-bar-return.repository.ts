import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import { MATERIAL_BAR_REUSABLE_MIN_MM } from "../domain/material-bars";
import type { BarReturnCommand, BarReturnPlaceQuery, BarReturnSnapshot } from "../validators/material-bars.validators";
import { identifyCutRemainderTx } from "./material-bar-remainder.repository";
import { lockMaterialBarReceiptLotTx } from "./material-bar-receipt.repository";
import { lockMaterialBarInventoryTx, readMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import {
  beginStockCommand, completeStockCommand, ensureStockBatchId, ensureStockLevel,
  getEmplacementMapping, repoCreateMovement, repoPostMovement, resolveUnitIdForArticle, type AuditContext,
} from "./stock-movement-core.repository";

async function lookup(tx: Pick<PoolClient, "query">, code: string) {
  const raw = code.trim().toUpperCase();
  const canonical = /^\d{4,}-[1-9]\d*$/.test(raw) ? "MP-" + raw : raw;
  const { rows } = await tx.query<{
    code: string; cutEventId: string | null; barId: string; batchId: string; expectedVersion: number; lengthMm: number;
    articleId: string; articleCode: string; lotId: string; lotCode: string;
    magasinId: string; sourceId: number; source: string; scope: string; qualityBlocked: boolean; reserved: boolean;
  }>(`SELECT bar.id::text AS "barId", b.id::text AS "batchId", bar.row_version AS "expectedVersion",
      bar.receipt_bar_code AS code,
      CASE WHEN last_change.action='CUT' AND last_change.remaining=bar.remaining_length_mm AND bar.initial_length_mm>bar.remaining_length_mm
        AND EXISTS(SELECT 1 FROM public.production_material_debits d WHERE d.command_key=last_change.command_key AND d.compensates_id IS NULL)
        THEN last_change.id::text END AS "cutEventId",
      bar.remaining_length_mm::float8 AS "lengthMm", a.id::text AS "articleId", a.code AS "articleCode",
      l.id::text AS "lotId", l.lot_code AS "lotCode", m.id::text AS "magasinId", m.stock_scope AS scope,
      e.id::int AS "sourceId", m.code||' · '||e.code AS source,
      (l.lot_status IS DISTINCT FROM 'LIBERE' OR bar.depreciated_length_mm > 0 OR EXISTS (SELECT 1 FROM public.stock_material_bar_reservations h
                 JOIN public.stock_reservations r ON r.id=h.reservation_id
                 WHERE h.bar_id=bar.id AND h.remaining_length_mm>0 AND r.status='ACTIVE' AND r.source_type='BAR_QUARANTINE')) AS "qualityBlocked",
      EXISTS (SELECT 1 FROM public.stock_material_bar_reservations r
          WHERE r.bar_id=bar.id AND r.remaining_length_mm>0) AS reserved
    FROM public.stock_material_bars bar
    JOIN public.stock_batches b ON b.id=bar.stock_batch_id
    JOIN public.stock_levels s ON s.id=b.stock_level_id
    JOIN public.articles a ON a.id=s.article_id AND a.article_category='matiere' AND lower(trim(a.unite))='mm'
    JOIN public.lots l ON l.id=b.lot_id AND l.article_id=a.id
    JOIN public.emplacements e ON e.location_id=s.location_id AND e.is_active AND e.allow_outbound
    JOIN public.magasins m ON m.id=e.magasin_id AND m.is_active AND m.stock_scope=l.stock_scope
    LEFT JOIN LATERAL (
      SELECT ev.id,ev.action,ev.command_key,(ev.after_state->>'remainingMm')::numeric AS remaining
      FROM public.stock_material_bar_events ev
      WHERE ev.bar_id=bar.id AND ev.action IN ('CUT','MOVE','COMPENSATE','RECONCILE')
      ORDER BY ev.created_at DESC,ev.id DESC LIMIT 1
    ) last_change ON true
    WHERE bar.retired_at IS NULL AND bar.receipt_bar_code=$1
      AND e.location_type IN ('PRODUCTION','STORAGE') AND NOT e.is_scrap LIMIT 2`, [canonical]);
  if (rows.length !== 1) throw new HttpError(404, "BAR_NOT_FOUND", "Vérifiez le code de la barre et son emplacement.");
  if (rows[0].qualityBlocked) throw new HttpError(409, "BAR_NOT_AVAILABLE",
    "Qualité bloquée. Isolez la barre et demandez le contrôle du lot à la Qualité.");
  if (rows[0].reserved) throw new HttpError(409, "BAR_NOT_AVAILABLE",
    "Barre encore réservée. Demandez au préparateur de vérifier le plan de coupe avant de la déplacer.");
  if (rows[0].lengthMm < MATERIAL_BAR_REUSABLE_MIN_MM) throw new HttpError(409, "BAR_NOT_AVAILABLE",
    `Retour impossible en dessous de ${MATERIAL_BAR_REUSABLE_MIN_MM} mm. Vérifiez le solde de la barre et le traitement des chutes avec le magasin.`);
  return rows[0];
}

export async function readReturnSnapshot(input: BarReturnSnapshot, tx: Pick<PoolClient, "query"> = pool) {
  const bar = await lookup(tx, input.code);
  if (bar.barId !== input.barId || bar.batchId !== input.batchId || bar.expectedVersion !== input.expectedVersion)
    throw new HttpError(409, "BAR_CHANGED", "La barre a changé. Relisez son emplacement et sa longueur.");
  return bar;
}

/** One compatible destination or no selection. A QR additionally pins its location identifier. */
export async function findReturnLocation(input: BarReturnPlaceQuery) {
  const bar = await readReturnSnapshot(input);
  const { rows } = await pool.query<{ id:number; code:string; magasinId:string; magasinCode:string }>(
    `SELECT e.id::int AS id, e.code, m.id::text AS "magasinId", m.code AS "magasinCode"
       FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
      WHERE (upper(e.code)=upper($1) OR ($2::bigint IS NULL AND 'LOC-'||upper(e.code)=upper($1)))
        AND ($2::bigint IS NULL OR e.id=$2::bigint)
        AND e.location_type='STORAGE' AND NOT e.is_scrap AND e.is_active AND e.allow_inbound
        AND m.is_active AND m.stock_scope=$3
      LIMIT 2`, [input.locationCode, input.locationId ?? null, bar.scope]);
  if (rows.length > 1)
    throw new HttpError(409, "BAR_LOCATION_AMBIGUOUS", "Plusieurs magasins ont ce code. Scannez le QR du casier ou choisissez le magasin.");
  const match = rows[0];
  if (!match) throw new HttpError(422, "BAR_LOCATION_UNAVAILABLE", "Casier inconnu ou indisponible pour cette barre. Choisissez un emplacement de stockage actif.");
  if (match.id === bar.sourceId)
    throw new HttpError(422, "BAR_LOCATION_UNCHANGED", "La barre est déjà à cet emplacement. Choisissez un autre casier.");
  return match;
}

export async function findReturnBar(code: string) {
  const source = await lookup(pool, code);
  const stores = await pool.query<{ id: string; code: string; name: string }>(
    `SELECT m.id::text AS id, COALESCE(m.code, m.code_magasin) AS code, COALESCE(m.name, m.libelle) AS name
       FROM public.magasins m
      WHERE m.stock_scope=$1 AND m.is_active AND EXISTS (
        SELECT 1 FROM public.emplacements e WHERE e.magasin_id=m.id AND e.id<>$2
          AND e.location_type='STORAGE' AND NOT e.is_scrap AND e.is_active AND e.allow_inbound
      ) ORDER BY COALESCE(m.code, m.code_magasin), m.id`, [source.scope, source.sourceId]);
  const { barId, batchId, expectedVersion, lengthMm, articleCode, lotCode, sourceId } = source;
  return { barId, batchId, expectedVersion, lengthMm, articleCode, lotCode, sourceId,
    source: source.source, code: source.code, newLabel: Boolean(source.cutEventId),
    scope: source.scope, sourceStoreId: source.magasinId, returnStores: stores.rows };
}

// A remainder is already included in the physical balance after cutting.
// A new code is issued only for a proven cut. A simple move keeps its identity.
export async function postBarReturn(body: BarReturnCommand, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const key = "bar-return:" + body.idempotencyKey;
    const command = await beginStockCommand(tx, { audit, idempotency_key: key,
      command_type: "MOVEMENT_POST", request_payload: { barReturn: body } });
    if (command.existing) return { ...command.existing.result_payload, replayed: true };
    const candidate = await lookup(tx, body.code);
    await lockMaterialBarReceiptLotTx(tx, candidate.lotId);
    const source = await lookup(tx, body.code);
    if (source.lotId !== candidate.lotId || source.barId !== body.barId || source.expectedVersion !== body.expectedVersion ||
        source.batchId !== body.batchId || source.lengthMm !== body.measuredMm)
      throw new HttpError(409, "BAR_CHANGED", "Mesure ou position différente. Relisez la barre avant le retour.");
    const dst = (await tx.query<{ magasin: string }>(`SELECT m.id::text AS magasin
      FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
      WHERE e.id=$1 AND e.location_type='STORAGE' AND NOT e.is_scrap AND e.is_active AND e.allow_inbound AND m.is_active AND m.stock_scope=$2
      FOR SHARE OF e,m`, [body.destinationId, source.scope])).rows[0];
    if (!dst || body.destinationId === source.sourceId)
      throw new HttpError(422, "BAR_DESTINATION", "Choisissez un autre emplacement de stockage dans la même base matière.");
    const target = await getEmplacementMapping(tx, dst.magasin, body.destinationId, "dst");
    const level = await ensureStockLevel(tx, { article_id: source.articleId, actor_user_id: audit.user_id,
      unit_id: await resolveUnitIdForArticle(tx, source.articleId, "mm"),
      warehouse_id: target.warehouse_id, location_id: target.location_id });
    const batch = await ensureStockBatchId(tx, { stock_level_id: level, lot_id: source.lotId });
    const from = await lockMaterialBarInventoryTx(tx, source.batchId);
    const to = await readMaterialBarInventoryTx(tx, batch);
    const draft = await repoCreateMovement({
      movement_type: "TRANSFER", reason_code: "RETOUR_MATIERE", notes: "Retour de barre " + source.code,
      idempotency_key: key + ":create", lines: [{ article_id: source.articleId, lot_id: source.lotId,
        qty: body.measuredMm, unite: "mm", src_magasin_id: source.magasinId, src_emplacement_id: source.sourceId,
        dst_magasin_id: dst.magasin, dst_emplacement_id: body.destinationId }],
    }, audit, { client: tx });
    const returned = source.cutEventId ? await identifyCutRemainderTx(tx, from, {
      barId: body.barId, version: body.expectedVersion, lengthMm: body.measuredMm, cutEventId: source.cutEventId,
      movementId: draft.movement.id, actor: audit.user_id,
    }) : { inventory: from, id: body.barId, version: body.expectedVersion, code: source.code };
    const posted = await repoPostMovement(draft.movement.id, { material_bars: {
      kind: "TRANSFER", expectedVersion: returned.inventory.version, expectedDestinationVersion: to.version,
      bars: [{ barId: returned.id, expectedVersion: returned.version }],
    } }, audit, key + ":post", tx);
    if (posted?.movement.status !== "POSTED") throw new HttpError(409, "BAR_NOT_POSTED", "Retour non enregistré.");
    const result = { movementId: posted.movement.id, movementNo: posted.movement.movement_no,
      bar: { id: returned.id, code: returned.code, lengthMm: body.measuredMm, batchId: batch, lotId: source.lotId,
        lotCode: source.lotCode, parentCode: source.cutEventId ? source.code : null } };
    await completeStockCommand(tx, { audit, command, command_type: "MOVEMENT_POST",
      resource_type: "stock_movement", resource_id: result.movementId, result_payload: result });
    return { ...result, replayed: false };
  });
}
