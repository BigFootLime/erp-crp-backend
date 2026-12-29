import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import type { BarHoldCommand } from "../validators/material-bars.validators";
import { isolationPositions, type BarPosition } from "./bar-isolation-read.repository";
import { lockMaterialBarReceiptLotTx } from "./material-bar-receipt.repository";
import { lockMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import { allocateMaterialBarReservationTx, planMaterialBarReservation } from "./material-bar-holds.repository";
import { releaseBarHoldTx, repoReleaseUnconsumedStockReservationTx } from "./stock-reservation.repository";
import { beginStockCommand, completeStockCommand, type AuditContext } from "./stock-movement-core.repository";

function changed(): never {
  throw new HttpError(409, "BAR_HOLD_CHANGED", "La barre ou sa réservation a changé. Actualisez le lot avant de choisir la barre.");
}

// A hold protects a single physical bar as unavailable in both the stock counters
// and the cutting allocations. It is never consumed, depreciated or split.
export async function protectBarTx(tx: PoolClient, input: {
  lotId: string; batchId: string; barId: string; expectedVersion: number; lengthMm: number;
  actor: number; reason: string; correlationId: string;
}) {
  const inventory = await lockMaterialBarInventoryTx(tx, input.batchId);
  const { batch } = inventory;
  if (batch.lotId !== input.lotId || inventory.status !== "CONFIRMED" ||
      !inventory.bars.some(b => b.id === input.barId && b.lengthMm === input.lengthMm)) changed();
  const plan = planMaterialBarReservation(inventory, input.lengthMm, [{
    barId: input.barId, expectedVersion: input.expectedVersion, quantityMm: input.lengthMm,
  }]);
  const level = await tx.query<{ location: string }>(`UPDATE public.stock_levels
    SET qty_reserved=qty_reserved+$2,updated_at=now(),updated_by=$3
    WHERE id=$1 AND qty_total-qty_reserved-qty_depreciated >= $2 RETURNING location_id::text AS location`,
  [batch.levelId, input.lengthMm, input.actor]);
  if (!level.rows[0]) changed();
  const held = await tx.query(`UPDATE public.stock_batches SET qty_reserved=qty_reserved+$2
    WHERE id=$1 AND qty_total-qty_reserved-qty_depreciated >= $2`, [batch.id,input.lengthMm]);
  if (held.rowCount !== 1) changed();
  const result = await tx.query<{ id: string }>(`INSERT INTO public.stock_reservations
    (article_id,location_id,lot_id,stock_batch_id,qty_reserved,source_type,source_id,status,reason,correlation_id,created_by,updated_by)
    VALUES($1,$2,$3,$4,$5,'BAR_QUARANTINE',$6,'ACTIVE',$7,$8,$9,$9) RETURNING id::text`,
  [batch.articleId, level.rows[0].location, input.lotId, batch.id, input.lengthMm, input.barId,
    input.reason, input.correlationId, input.actor]);
  await allocateMaterialBarReservationTx(tx, inventory, plan, {
    reservationId: result.rows[0].id, actor: input.actor, commandKey: input.correlationId, reason: input.reason,
  });
}

export async function unprotectBarTx(tx: PoolClient, bar: BarPosition, reason: string, audit: AuditContext, key: string) {
  if (!bar.quarantine || !await releaseBarHoldTx(tx, bar.quarantine.id, bar.id, {
    expected_version: bar.quarantine.version, reason,
  }, audit, key)) changed();
}

export async function postBarHold(lotId: string, body: BarHoldCommand, audit: AuditContext, mayReleaseReservation: boolean) {
  const hold = body.action === "HOLD";
  if (body.release && (!mayReleaseReservation || !hold)) {
    throw new HttpError(403, "RESERVATION_FORBIDDEN", "Demandez au préparateur de retirer la réservation de cette barre.");
  }
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const key = "bar-hold:" + body.idempotencyKey;
    const command = await beginStockCommand(tx, { audit, idempotency_key: key,
      command_type: "LOT_QUALITY_CHANGE", request_payload: { lotId, barDecision: body } });
    if (command.existing) return { ...command.existing.result_payload, replayed: true };
    const status = await lockMaterialBarReceiptLotTx(tx, lotId);
    if (status !== "LIBERE") throw new HttpError(409, "BAR_WHOLE_LOT_BLOCKED",
      "Le lot entier est bloqué. Consultez la décision du lot avant de traiter une barre seule.");
    const lot = await tx.query("SELECT updated_at::text AS version FROM public.lots WHERE id=$1", [lotId]);
    if (lot.rows[0]?.version !== body.expectedLotVersion) changed();
    const [bar] = await isolationPositions(tx, lotId, body.barId);
    if (!bar || bar.batchId !== body.batchId || bar.sourceId !== body.sourceId || bar.version !== body.expectedVersion ||
        bar.depreciatedMm > 0 || hold === Boolean(bar.quarantine)) changed();
    if (bar.inPrison) throw new HttpError(409, "BAR_IN_PRISON", "Enregistrez la sortie de Prison avant de libérer la barre.");
    const reservation = bar.holds[0];
    if (reservation || body.release) {
      if (!hold || bar.holds.length !== 1 || !reservation?.releasable || body.release?.id !== reservation.id ||
          body.release.version !== reservation.version) changed();
      const released = await repoReleaseUnconsumedStockReservationTx(tx, reservation.id, {
        expected_version: reservation.version, reason: "Quarantaine de " + bar.code + " · " + body.reason,
      }, audit, key + ":unreserve");
      if (!released) changed();
    }
    if (hold) {
      await protectBarTx(tx, {
        lotId, batchId: bar.batchId, barId: bar.id, expectedVersion: bar.version + (reservation ? 1 : 0),
        lengthMm: bar.lengthMm, reason: body.reason, actor: audit.user_id, correlationId: command.correlation_id,
      });
    } else {
      await unprotectBarTx(tx, bar, body.reason, audit, key + ":release");
    }
    const result = { lotId, lot_status: status, barId:bar.id, barCode:bar.code, lengthMm:bar.lengthMm,
      location:bar.source, reason:body.reason, quarantined:hold, ofNumber:reservation?.ofNumber };
    await tx.query("UPDATE public.lots SET updated_at=clock_timestamp(),updated_by=$2 WHERE id=$1", [lotId,audit.user_id]);
    await tx.query(`INSERT INTO public.stock_lot_event_log
      (lot_id,event_type,old_values,new_values,actor_user_id,correlation_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [lotId,hold ? "BAR_HELD" : "BAR_RELEASED", { lot_status: status, quarantined: !hold }, result, audit.user_id, command.correlation_id]);
    await completeStockCommand(tx, { audit, command, command_type:"LOT_QUALITY_CHANGE",
      resource_type:"stock_material_bar", resource_id:bar.id, result_payload:result });
    return { ...result, replayed: false };
  });
}
