import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import type { BarIsolationCommand } from "../validators/material-bars.validators";
import { protectBarTx, unprotectBarTx } from "./bar-hold.repository";
import { isolationDestinations, isolationPositions } from "./bar-isolation-read.repository";
import { lockMaterialBarReceiptLotTx } from "./material-bar-receipt.repository";
import { lockMaterialBarInventoryTx, readMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import { repoReleaseUnconsumedStockReservationTx } from "./stock-reservation.repository";
import {
  beginStockCommand, completeStockCommand, ensureStockBatchId, ensureStockLevel,
  getEmplacementMapping, repoCreateMovement, repoPostMovement, resolveUnitIdForArticle, type AuditContext,
} from "./stock-movement-core.repository";

export async function postBarIsolation(lotId: string, body: BarIsolationCommand, audit: AuditContext, mayReleaseReservation: boolean) {
  if (body.release && !mayReleaseReservation) throw new HttpError(403, "RESERVATION_FORBIDDEN",
    "Demandez au préparateur de retirer la réservation de cette barre.");
  return moveBar(lotId, body, audit);
}

async function moveBar(lotId: string, body: BarIsolationCommand, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const key = "bar-isolation:" + body.idempotencyKey;
    const command = await beginStockCommand(tx, { audit, idempotency_key: key,
      command_type: "MOVEMENT_POST", request_payload: { lotId, barIsolation: body } });
    if (command.existing) return { ...command.existing.result_payload, replayed: true };

    const status = await lockMaterialBarReceiptLotTx(tx, lotId);
    const lot = (await tx.query<{ article: string; version: string }>(
      'SELECT article_id::text AS article,updated_at::text AS version FROM public.lots WHERE id=$1', [lotId])).rows[0];
    const isolate = body.action === "ISOLATE";
    if (!lot || lot.version !== body.expectedLotVersion || !["QUARANTAINE", "EN_ATTENTE", "BLOQUE", "LIBERE"].includes(status ?? ""))
      throw new HttpError(409, "LOT_CHANGED", "Le statut du lot a changé. Actualisez le lot avant le déplacement.");
    await tx.query(`SELECT e.id FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
      WHERE e.id IN ($1,$2) ORDER BY e.id FOR SHARE OF e,m`, [body.sourceId, body.destinationId]);
    await tx.query(`SELECT bar.id FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
      WHERE bar.id=$1 AND b.lot_id=$2 FOR UPDATE OF bar`, [body.barId,lotId]);
    const [bar] = await isolationPositions(tx, lotId, body.barId);
    if (!bar || bar.inPrison === isolate || !bar.canLeave || bar.version !== body.expectedVersion ||
        bar.sourceId !== body.sourceId || bar.batchId !== body.batchId || bar.depreciatedMm > 0)
      throw new HttpError(409, "BAR_CHANGED", "Vérifiez la position et l’état de la barre avant de la déplacer.");
    if (status === "LIBERE" && !bar.quarantine)
      throw new HttpError(409, "LOT_CHANGED", "Mettez cette barre en quarantaine avant de la déplacer en Prison.");
    const [destination] = await isolationDestinations(tx, [bar.magasinId], body.destinationId);
    if (!destination || destination.prison !== isolate)
      throw new HttpError(422, "BAR_DESTINATION", isolate
        ? "Choisissez un emplacement Prison actif du même magasin, hors retours clients."
        : "Choisissez un emplacement de stockage actif du même magasin.");

    const hold = bar.holds[0];
    if (hold || body.release) {
      if (!isolate || bar.holds.length !== 1 || !hold?.releasable || body.release?.id !== hold.id || body.release.version !== hold.version)
        throw new HttpError(409, "BAR_RESERVATION_CHANGED", "Relisez les réservations de la barre avec le préparateur avant de la déplacer.");
      const released = await repoReleaseUnconsumedStockReservationTx(tx, hold.id, {
        expected_version: hold.version, reason: "Mise en Prison de " + bar.code + " · " + body.reason,
      }, audit, key + ":unreserve");
      if (!released) throw new HttpError(409, "BAR_RESERVATION_CHANGED", "Réservation introuvable. Actualisez le lot.");
    }

    if (bar.quarantine) {
      // The lot stays locked until this same bar is protected again at its destination.
      await unprotectBarTx(tx, bar, body.reason, audit, key + ":move-hold");
    }
    const target = await getEmplacementMapping(tx, destination.magasinId, destination.id, "dst");
    const level = await ensureStockLevel(tx, { article_id: lot.article, actor_user_id: audit.user_id,
      unit_id: await resolveUnitIdForArticle(tx, lot.article, "mm"),
      warehouse_id: target.warehouse_id, location_id: target.location_id });
    const batch = await ensureStockBatchId(tx, { stock_level_id: level, lot_id: lotId });
    const from = await lockMaterialBarInventoryTx(tx, bar.batchId);
    // Releasing an allocation advances the version of the already locked bar.
    const current = from.bars.find(b => b.id === bar.id);
    if (!current || current.lengthMm !== bar.lengthMm || current.version !== bar.version + (hold || bar.quarantine ? 1 : 0))
      throw new HttpError(409, "BAR_CHANGED", "La barre a changé. Relisez le lot avant le déplacement.");
    const to = await readMaterialBarInventoryTx(tx, batch);
    const draft = await repoCreateMovement({
      movement_type: "TRANSFER", reason_code: isolate ? "MISE_EN_PRISON" : "SORTIE_PRISON",
      source_document_type: "MATERIAL_BAR_ISOLATION", source_document_id: bar.id,
      notes: bar.code + " · " + body.reason, idempotency_key: key + ":create",
      lines: [{ article_id: lot.article, lot_id: lotId, qty: bar.lengthMm, unite: "mm",
        src_magasin_id: bar.magasinId, src_emplacement_id: bar.sourceId,
        dst_magasin_id: destination.magasinId, dst_emplacement_id: destination.id }],
    }, audit, { client: tx, trusted_source_flow: true });
    const posted = await repoPostMovement(draft.movement.id, { material_bars: {
      kind: "TRANSFER", expectedVersion: from.version, expectedDestinationVersion: to.version,
      bars: [{ barId: bar.id, expectedVersion: current.version }],
    } }, audit, key + ":post", tx);
    if (posted?.movement.status !== "POSTED") throw new HttpError(409, "BAR_NOT_POSTED", "Déplacement non enregistré. Actualisez le lot.");
    if (bar.quarantine) {
      const [moved] = await isolationPositions(tx, lotId, bar.id);
      if (!moved || moved.batchId !== batch || moved.sourceId !== destination.id)
        throw new HttpError(409, "BAR_CHANGED", "Emplacement non confirmé. Actualisez le lot.");
      await protectBarTx(tx, {
        lotId, batchId:batch, barId:bar.id, expectedVersion:moved.version, lengthMm:bar.lengthMm,
        actor:audit.user_id, reason:bar.quarantine.reason, correlationId:command.correlation_id,
      });
    }
    const result = { movementId: posted.movement.id, quarantined: Boolean(bar.quarantine), movementNo: posted.movement.movement_no,
      barId: bar.id, barCode: bar.code, lengthMm: bar.lengthMm, location: destination.label, lotId,
      lot_status: status, reason: body.reason, reservationId: hold?.id, ofNumber: hold?.ofNumber };
    // A movement also invalidates a concurrent decision prepared on the old lot position.
    await tx.query("UPDATE public.lots SET updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1", [lotId,audit.user_id]);
    await tx.query(`INSERT INTO public.stock_lot_event_log
      (lot_id,event_type,old_values,new_values,actor_user_id,correlation_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [lotId, isolate ? "BAR_ISOLATED" : "BAR_RESTORED", { location: bar.source, lot_status: status },
      result, audit.user_id, command.correlation_id]);
    await completeStockCommand(tx, { audit, command, command_type: "MOVEMENT_POST",
      resource_type: "stock_movement", resource_id: result.movementId, result_payload: result });
    return { ...result, replayed: false };
  });
}
