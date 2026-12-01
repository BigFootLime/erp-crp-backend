import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

export const TREATMENT_RECEIPT_PREPARE = "RECEIPT_PREPARE_TREATMENT";

export function treatmentReceiptDraftSql(receipt: string, actor: string) {
  return `${receipt}.confirmation_state='DRAFT' AND ${receipt}.status='OPEN' AND ${receipt}.created_by=${actor}
    AND EXISTS(SELECT 1 FROM public.consumable_commands command WHERE command.actor_id=${actor}
      AND command.command_type='${TREATMENT_RECEIPT_PREPARE}' AND command.response->>'id'=${receipt}.id::text)`;
}

export function treatmentReceiptLineSql(line: string) {
  return `(EXISTS(SELECT 1 FROM public.reception_subcontract_origins o WHERE o.receipt_line_id=${line}.id)
    OR EXISTS(SELECT 1 FROM public.commande_fournisseur_ligne purchase JOIN public.subcontract_work_packages p ON p.supplier_order_line_id=purchase.id
      WHERE purchase.id=${line}.commande_fournisseur_ligne_id AND purchase.type='SOUS_TRAITANCE' AND p.status='SENT'))`;
}

export function treatmentReceiptDocumentSql(doc: string, actor: string) {
  return `${doc}.document_type='BON_LIVRAISON'
    AND (
      EXISTS (SELECT 1 FROM public.receptions_fournisseurs r WHERE r.id=${doc}.reception_id
        AND ${treatmentReceiptDraftSql("r", actor)})
      OR EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.reception_id=${doc}.reception_id
        AND ${treatmentReceiptLineSql("l")} AND (l.id=${doc}.reception_line_id OR
          (${doc}.reception_line_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.reception_fournisseur_lignes mixed
            WHERE mixed.reception_id=l.reception_id AND NOT ${treatmentReceiptLineSql("mixed")}))))
    )`;
}

export async function assertTreatmentReceiptDraft(tx: Pick<PoolClient, "query">, receiptId: string, actor: number) {
  const found = await tx.query(`SELECT r.id FROM public.receptions_fournisseurs r WHERE r.id=$1::uuid
    AND ${treatmentReceiptDraftSql("r", "$2")} FOR UPDATE`, [receiptId, actor]);
  if (!found.rowCount) throw new HttpError(403, "TREATMENT_RECEIPT_DRAFT_REQUIRED", "Ouvrez votre brouillon de retour de traitement.");
}
