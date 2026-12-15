import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { receivedMaterialBarLengths, type ReceivedBarGroup } from "../domain/material-bar-receipt";
import { assertMaterialBarSchema, lockMaterialBarInventoryTx, readMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import { allocateReceivedBarCodesTx } from "./material-bar-receipt-code.repository";

type Db = Pick<PoolClient, "query">;
type Opening = {
  articleId: string; levelId: string; lotId: string; lotCode: string; batchId: string;
  movementId: string; actor: number; quantityMm: number; groups: readonly ReceivedBarGroup[];
};
const changed = () => new HttpError(409, "HISTORICAL_BAR_OPENING_CHANGED",
  "Vérifiez la matière, le lot et les longueurs. Aucune barre n’a été ajoutée.");

/**
 * An OLD opening is posted directly, never through a receipt draft. Its new lot,
 * physical entry, identities and audit share the caller's transaction. No existing
 * batch or historical bar can be reconciled here. Use inventory for a prior import.
 */
export async function applyHistoricalMaterialBarsTx(tx: Db, input: Opening) {
  const { batchId, levelId, lotId, lotCode, articleId, movementId, quantityMm, actor } = input;
  const lengths = receivedMaterialBarLengths(input.groups, quantityMm);
  await assertMaterialBarSchema(tx);
  const state = await lockMaterialBarInventoryTx(tx, batchId);
  const batch = state.batch;
  if (state.status !== "UNCONFIRMED" || state.revision !== 0 || state.bars.length ||
      state.holds.length || state.reservations.length || batch.movementCount !== "1" ||
      batch.id !== batchId || batch.levelId !== levelId || batch.lotId !== lotId || batch.lotCode !== lotCode ||
      batch.articleId !== articleId.toLowerCase() || batch.unit !== "mm" ||
      batch.physicalMm !== quantityMm || batch.reservedMm !== 0 || (batch.depreciatedMm ?? 0) !== 0)
    throw changed();

  const proof = await tx.query(`SELECT m.id FROM public.stock_movements m
    JOIN public.stock_movement_lines line ON line.movement_id=m.id AND line.line_no=1
    JOIN public.stock_levels level ON level.id=m.stock_level_id AND level.article_id=m.article_id
    JOIN public.units u ON u.id=level.unit_id
    JOIN public.lots lot ON lot.id=line.lot_id AND lot.article_id=m.article_id
    JOIN public.articles_matiere mp ON mp.article_id=m.article_id
    WHERE m.id=$1::uuid AND m.stock_batch_id=$2::uuid AND m.article_id=$3::uuid AND line.lot_id=$4::uuid
      AND line.article_id=m.article_id AND m.qty=$5 AND line.qty=m.qty AND m.posted_by=$6
      AND m.status='POSTED' AND m.movement_type='IN' AND m.source_document_type='CERP_HISTORICAL_OPENING'
      AND m.reason_code='HISTORICAL_OPENING' AND lot.source_scope='OLD' AND mp.barre_a_decouper
      AND lower(trim(u.code::text))='mm' AND lower(trim(line.unite))='mm' AND m.stock_level_id=$7::uuid
    FOR SHARE OF mp`, [movementId, batchId, articleId, lotId, quantityMm, actor, levelId]);
  if (proof.rows.length !== 1) throw changed();

  const codes = await allocateReceivedBarCodesTx(tx, batch, lengths.length);
  if (codes.length !== lengths.length || new Set(codes).size !== codes.length ||
      codes.some(code => !code.startsWith(lotCode + "-") || !/^MP-[0-9]{4,}-[1-9][0-9]*$/.test(code))) throw changed();
  const ids = lengths.map(() => randomUUID());
  await tx.query(`INSERT INTO public.stock_material_bar_inventories(stock_batch_id,movement_count,confirmed_by,note)
    VALUES($1::uuid,1,$2,'Barres déclarées lors de la reprise du stock OLD')`, [batchId, actor]);

  // Allocate codes once per lot and record the whole set in constant round trips.
  // Never rely on database return order to pair a label and a length.
  const events = await tx.query(`WITH added AS (
    INSERT INTO public.stock_material_bars
      (id,stock_batch_id,initial_length_mm,remaining_length_mm,created_by,updated_by,receipt_bar_code)
    SELECT b.id,$1::uuid,b.mm,b.mm,$5::integer,$5::integer,b.code
    FROM unnest($2::uuid[],$3::numeric[],$4::text[]) WITH ORDINALITY AS b(id,mm,code,ord) ORDER BY b.ord
    RETURNING id,stock_batch_id,initial_length_mm,receipt_bar_code)
    INSERT INTO public.stock_material_bar_events
      (bar_id,command_key,action,stock_movement_id,before_state,after_state,reason,created_by)
    SELECT id,$6::uuid,'INITIALIZE',$6::uuid,NULL,jsonb_build_object(
      'id',id,'batchId',stock_batch_id,'lengthMm',initial_length_mm,'version',1,'holds','[]'::jsonb,
      'source','HISTORICAL_OPENING','code',receipt_bar_code),'Reprise du stock OLD',$5::integer FROM added`,
    [batchId, ids, lengths, codes, actor, movementId]);
  if (events.rowCount !== ids.length) throw changed();

  const verified = await readMaterialBarInventoryTx(tx, batchId);
  if (verified.status !== "CONFIRMED" || verified.bars.length !== ids.length ||
      verified.batch.movementCount !== "1" || verified.batch.physicalMm !== quantityMm ||
      verified.batch.lotId !== lotId || verified.batch.id !== batchId) throw changed();
  const byId = new Map(verified.bars.map(bar => [bar.id, bar]));
  return ids.map((id, index) => {
    const bar = byId.get(id);
    if (!bar || !bar.code || bar.batchId !== batchId || bar.code !== codes[index] ||
        bar.initialLengthMm !== lengths[index] || bar.lengthMm !== lengths[index]) throw changed();
    return { id, code: bar.code, lengthMm: bar.lengthMm };
  });
}
