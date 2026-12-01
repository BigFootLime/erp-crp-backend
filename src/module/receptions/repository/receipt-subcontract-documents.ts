import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { assertReceiptDocumentIntegrity } from "./receipt-delivery-note.repository";

type Db = Pick<PoolClient, "query">;
type DocumentKind = "BON_LIVRAISON" | "CERTIFICAT_CONFORMITE" | "CERTIFICAT_MATIERE";
type Document = { id: string; kind: DocumentKind; sha256: string; size_bytes: string; storage_path: string };

export const receiptSubcontractDocumentLabels: Record<DocumentKind, string> = {
  BON_LIVRAISON: "Bon de livraison",
  CERTIFICAT_CONFORMITE: "Certificat de conformité des pièces",
  CERTIFICAT_MATIERE: "Certificat de la matière utilisée",
};

export async function assertSubcontractReceiptDocuments(
  tx: Db, receptionId: string, receiptLineId: string, supplierMaterial: boolean,
) {
  const { rows } = await tx.query<Document>(
    `SELECT id::text,sha256,size_bytes::text,storage_path,
       CASE WHEN document_type='AUTRE' AND upper(trim(label))='CERTIFICAT_CONFORMITE'
         THEN 'CERTIFICAT_CONFORMITE' ELSE document_type END AS kind
     FROM public.reception_fournisseur_documents
     WHERE reception_id=$1::uuid AND removed_at IS NULL
       AND (reception_line_id=$2::uuid OR (reception_line_id IS NULL AND document_type='BON_LIVRAISON'))
     ORDER BY created_at DESC,id FOR SHARE`, [receptionId,receiptLineId],
  );
  const requirements: DocumentKind[] = ["BON_LIVRAISON", "CERTIFICAT_CONFORMITE"];
  if (supplierMaterial) requirements.push("CERTIFICAT_MATIERE");
  const missing = requirements.filter(kind => !rows.some(doc => doc.kind === kind));
  if (missing.length) {
    throw new HttpError(409, "SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      "Joignez les documents requis au retour : " + missing.map(kind => receiptSubcontractDocumentLabels[kind]).join(", ") + ".",
      { documentCodes: missing });
  }
  const proof: Array<{ id: string; kind: DocumentKind; sha256: string }> = [];
  for (const kind of requirements) {
    const doc = rows.find(candidate => candidate.kind === kind)!;
    await assertReceiptDocumentIntegrity(doc, receiptSubcontractDocumentLabels[kind], "SUBCONTRACT_RETURN_DOCUMENT");
    proof.push({ id: doc.id, kind, sha256: doc.sha256 });
  }
  return proof;
}
