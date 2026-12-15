import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import type { CumpJournalSource } from "../domain/cump-posting-source";

type Tx = Pick<PoolClient, "query">;

export const returnCompensationBlocker = {
  code: "CUSTOMER_RETURN_COMPENSATION_FORBIDDEN",
  message: "Ce mouvement est lié à un retour physique client. Vérifiez le bon de livraison et le contrôle du lot.",
};

export async function customerReturnOwnsMovement(tx: Tx, movementId: string) {
  return (await tx.query(`SELECT 1 FROM public.delivery_customer_returns
    WHERE movement_id=$1::uuid OR original_movement_id=$1::uuid LIMIT 1`, [movementId])).rows.length > 0;
}

export async function preventManualReturnRelease(tx: Tx, lotId: string) {
  if ((await tx.query("SELECT 1 FROM public.delivery_customer_returns WHERE lot_id=$1::uuid", [lotId])).rows.length)
    throw new HttpError(409, "CUSTOMER_RETURN_CONTROL_REQUIRED", "Libérez le lot de retour depuis son contrôle qualité.");
}

// Generic stock exits already check Quality 360. Even destruction and depreciation need a decision
// for this particular lot. The database guard also covers indirect inventory movements.
export async function requireReturnDisposition(tx: Tx, lotIds: string[]) {
  if (!lotIds.length) return;
  const blocked = await tx.query(`SELECT 1 FROM public.delivery_customer_returns r
    LEFT JOIN LATERAL (
      SELECT q.id,q.validation_date FROM public.quality_control q WHERE q.lot_id=r.lot_id AND q.source_type='LOT'
        AND q.source_id=r.lot_id::text AND q.trigger_type='RECHECK' AND q.status::text<>'CANCELLED'
      ORDER BY q.control_date DESC,q.id DESC LIMIT 1
    ) c ON true
    WHERE r.lot_id=ANY($1::uuid[]) AND (c.validation_date IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.quality_release_decision d WHERE d.quality_control_id=c.id AND d.object_type='LOT'
        AND d.object_id=r.lot_id::text AND d.decision IN ('FULL','PARTIAL','REJECT')))
    LIMIT 1`, [lotIds]);
  if (blocked.rows.length)
    throw new HttpError(409, "CUSTOMER_RETURN_CONTROL_REQUIRED", "Contrôlez le retour client et validez sa disposition avant la sortie.");
}

// The immutable stock journal and immutable receipt are committed by the same transaction.
// Keep the original issue value, even on a partial return. Never use a credit amount as its cost.
export async function originalCustomerIssue(tx: Tx, row: CumpJournalSource) {
  const snapshot = row.source_snapshot as Record<string, unknown> | null;
  if (snapshot?.movement_type !== "IN" || snapshot.source_document_type !== "BON_LIVRAISON") return null;
  const proof = await tx.query<{ id: string; original_movement_id: string }>(`
    SELECT id::text,original_movement_id::text FROM public.delivery_customer_returns
    WHERE movement_id=$1::uuid AND delivery_id::text=$2 AND quantity=$3::numeric`,
    [row.movement_id,snapshot.source_document_id,snapshot.quantity]);
  return proof.rows[0] ?? null;
}
