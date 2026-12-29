import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";

export function returnAlreadyRegistered() {
  return new HttpError(409, "SUBCONTRACT_RETURN_ALREADY_REGISTERED",
    "Ce lot a déjà été enregistré en retour. Ouvrez la réception et rattachez le retour existant à son départ.");
}

/** Compatibility endpoint. Both paths lock the planning revision and the package.
 * The receipt is then the only authority for the incoming lot and quantity. */
export async function assertSubcontractReturnReceipt(
  tx: PoolClient,
  input: { packageId: string; orderLineId: string; lotId: string; quantity: number; unit: string },
) {
  const { packageId, orderLineId, lotId, quantity, unit } = input;
  const previous = await tx.query(`SELECT 1 FROM public.subcontract_work_package_ledger
    WHERE package_id=$1::uuid AND lot_id=$2::uuid AND event_type='RETURN' LIMIT 1`, [packageId, lotId]);
  if (previous.rowCount) throw returnAlreadyRegistered();

  const result = await tx.query<{ eligible: boolean }>(`
    SELECT r.status='OPEN' AND r.origin_type='SUPPLIER'
      AND r.confirmation_state IS DISTINCT FROM 'DRAFT'
      AND rl.commande_fournisseur_ligne_id=cl.id AND r.fournisseur_id=cf.fournisseur_id
      AND (r.commande_fournisseur_id IS NULL OR r.commande_fournisseur_id=cf.id)
      AND rl.article_id=cl.article_id AND lot.article_id=rl.article_id
      AND upper(btrim(rl.unite))=$3 AND rl.qty_received=$4::numeric
      AND NOT EXISTS (SELECT 1 FROM public.reception_subcontract_origins binding
        WHERE binding.receipt_line_id=rl.id) AS eligible
    FROM public.reception_fournisseur_lignes rl
    JOIN public.receptions_fournisseurs r ON r.id=rl.reception_id
    JOIN public.lots lot ON lot.id=rl.lot_id
    JOIN public.commande_fournisseur_ligne cl ON cl.id=$1::uuid
    JOIN public.commande_fournisseur cf ON cf.id=cl.commande_id
    WHERE rl.lot_id=$2::uuid LIMIT 2 FOR UPDATE OF rl,r NOWAIT`,
    [orderLineId, lotId, unit, quantity]);
  if (result.rows.length !== 1 || !result.rows[0].eligible) {
    throw new HttpError(409, "SUBCONTRACT_RETURN_RECEIPT_MISMATCH",
      "Le lot, la quantité ou l’unité ne correspond pas à une réception ouverte de cette ligne. Vérifiez le bon de réception et le départ.");
  }
}
