import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { readMaterialBarInventoryTx, type MaterialBarInventory } from "./material-bar-inventory.repository";
import { allocateReceivedBarCodesTx } from "./material-bar-receipt-code.repository";

type Db = Pick<PoolClient, "query">;

function changed(): never {
  throw new HttpError(409, "BAR_CHANGED", "La barre a changé. Relisez le dernier débit avant de la ranger.");
}

/**
 * The cut already removed the consumed length. Replace the remaining physical
 * identity under the stock locks, without a second IN or OUT. Only the child
 * travels on the canonical TRANSFER. A correction of that transfer can then
 * move the child back without reviving an obsolete label.
 */
export async function identifyCutRemainderTx(tx: Db, current: MaterialBarInventory, input: {
  barId: string; version: number; lengthMm: number; cutEventId: string; actor: number; movementId: string;
}) {
  const parent = current.bars.find(bar => bar.id === input.barId);
  if (current.status !== "CONFIRMED" || !parent?.code || parent.version !== input.version ||
      parent.lengthMm !== input.lengthMm || parent.initialLengthMm <= parent.lengthMm || parent.depreciatedMm ||
      current.holds.some(hold => hold.barId === parent.id && hold.remainingMm > 0)) changed();

  const { batch } = current;
  const [number] = await allocateReceivedBarCodesTx(tx, batch, 1);
  const id = randomUUID();
  const closed = await tx.query(`UPDATE public.stock_material_bars
    SET remaining_length_mm=0, retired_at=now(), updated_at=now(), updated_by=$5, row_version=row_version+1
    WHERE id=$1::uuid AND stock_batch_id=$2::uuid AND row_version=$3 AND remaining_length_mm=$4
      AND retired_at IS NULL AND depreciated_length_mm=0 RETURNING id`,
    [parent.id, batch.id, input.version, input.lengthMm, input.actor]);
  if (closed.rowCount !== 1) changed();
  const created = (await tx.query<{ code: string }>(`INSERT INTO public.stock_material_bars
      (id,stock_batch_id,initial_length_mm,remaining_length_mm,created_by,updated_by,receipt_bar_code)
    VALUES ($1::uuid,$2::uuid,$3,$3,$4,$4,$5)
    RETURNING receipt_bar_code AS code`,
    [id, batch.id, input.lengthMm, input.actor, number])).rows[0];
  const proof = { source: "CUT_REMAINDER", cutEventId: input.cutEventId, lotId: batch.lotId, batchId: batch.id,
    parentBarId: parent.id, parentCode: parent.code, childBarId: id, childCode: created.code, returnedMm: input.lengthMm };
  const reason = "Retour du reste de " + parent.code + " sous le numéro " + created.code;
  // Both immutable geometry events share the transfer's command key. The only
  // stock_movement_id proof for compensation remains the canonical MOVE.
  await tx.query(`INSERT INTO public.stock_material_bar_events
    (bar_id,command_key,action,before_state,after_state,reason,created_by) VALUES
    ($1::uuid,$3::uuid,'RECONCILE',$4::jsonb,$5::jsonb,$7,$8),
    ($2::uuid,$3::uuid,'INITIALIZE',NULL,$6::jsonb,$7,$8)`,
    [parent.id, id, input.movementId, JSON.stringify(parent),
      JSON.stringify({ ...proof, id: parent.id, version: parent.version + 1, lengthMm: 0, retired: true }),
      JSON.stringify({ ...proof, id, version: 1, lengthMm: input.lengthMm, code: created.code, holds: [] }), reason, input.actor]);
  await tx.query(`UPDATE public.stock_material_bar_inventories SET row_version=row_version+1
    WHERE stock_batch_id=$1::uuid`, [batch.id]);
  const inventory = await readMaterialBarInventoryTx(tx, batch.id);
  if (inventory.status !== "CONFIRMED" || inventory.batch.physicalMm !== batch.physicalMm ||
      inventory.bars.some(bar => bar.id === parent.id) ||
      !inventory.bars.some(bar => bar.id === id && bar.code === created.code && bar.lengthMm === input.lengthMm)) changed();
  return { inventory, id, code: created.code, version: 1 };
}
