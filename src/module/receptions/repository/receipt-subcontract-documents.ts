import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { assertReceiptDocumentIntegrity } from "./receipt-delivery-note.repository";

type Db = Pick<PoolClient, "query">;
type DocumentKind = "BON_LIVRAISON" | "CERTIFICAT_CONFORMITE" | "CERTIFICAT_MATIERE" | "CERTIFICAT_TRAITEMENT";
type CertificateKind = Extract<DocumentKind, "CERTIFICAT_MATIERE" | "CERTIFICAT_TRAITEMENT">;
type Document = { id: string; kind: DocumentKind; sha256: string; size_bytes: string; storage_path: string };

export const receiptSubcontractDocumentLabels: Record<DocumentKind, string> = {
  BON_LIVRAISON: "Bon de livraison",
  CERTIFICAT_CONFORMITE: "Certificat de conformité des pièces",
  CERTIFICAT_MATIERE: "Certificat matière (CCPU)",
  CERTIFICAT_TRAITEMENT: "Certificat de traitement",
};

const crpDocuments: DocumentKind[] = ["BON_LIVRAISON", "CERTIFICAT_CONFORMITE"];
export const supplierDocuments: DocumentKind[] = ["BON_LIVRAISON", "CERTIFICAT_CONFORMITE", "CERTIFICAT_MATIERE"];
const treatmentDocuments: DocumentKind[] = ["BON_LIVRAISON", "CERTIFICAT_TRAITEMENT"];
const materialDocuments: DocumentKind[] = ["BON_LIVRAISON", "CERTIFICAT_MATIERE"];

async function readReceiptDocuments(
  tx: Db, receptionId: string, receiptLineId: string, allowSingleLineHeaderCertificate: boolean, lock: boolean,
) {
  const { rows } = await tx.query<Document>(
    `SELECT d.id::text,d.sha256,d.size_bytes::text,d.storage_path,
       CASE
         WHEN d.document_type='AUTRE' AND upper(trim(d.label))='CERTIFICAT_CONFORMITE' THEN 'CERTIFICAT_CONFORMITE'
         WHEN d.document_type='AUTRE' AND (upper(trim(d.label))='CERTIFICAT_TRAITEMENT'
           OR d.label LIKE 'CERTIFICAT_TRAITEMENT:%') THEN 'CERTIFICAT_TRAITEMENT'
         ELSE d.document_type END AS kind
     FROM public.reception_fournisseur_documents d
     WHERE d.reception_id=$1::uuid AND d.removed_at IS NULL
       AND (d.reception_line_id=$2::uuid OR (d.reception_line_id IS NULL AND (
         d.document_type='BON_LIVRAISON' OR ($3 AND (
           (coalesce(d.label,'') NOT LIKE 'CCPU:%' AND coalesce(d.label,'') NOT LIKE 'CERTIFICAT_TRAITEMENT:%' AND
             (SELECT count(*)=1 FROM public.reception_fournisseur_lignes WHERE reception_id=$1::uuid))
           OR EXISTS (
             SELECT 1 FROM public.reception_fournisseur_lignes l WHERE l.id=$2::uuid
               AND l.reception_id=$1::uuid AND (
                 (d.document_type='CERTIFICAT_MATIERE' AND d.label='CCPU:' || l.commande_fournisseur_ligne_id::text)
                 OR (d.document_type='AUTRE' AND d.label='CERTIFICAT_TRAITEMENT:' || l.commande_fournisseur_ligne_id::text)
               )
           )
         ))
       )))
     ORDER BY d.created_at DESC,d.id ${lock ? "FOR SHARE OF d" : ""}`, [receptionId,receiptLineId,allowSingleLineHeaderCertificate],
  );
  return rows;
}

export async function readMissingReceiptDocuments(tx: Db, receptionId: string, receiptLineId: string, kind: "material" | "treatment" | "supplier" | "crp") {
  const rows = await readReceiptDocuments(tx, receptionId, receiptLineId, kind === "material" || kind === "treatment", false);
  return (kind === "supplier" ? supplierDocuments : kind === "crp" ? crpDocuments : kind === "material" ? materialDocuments : treatmentDocuments).filter(code => !rows.some(doc => doc.kind === code));
}

async function assertReceiptDocuments(
  tx: Db, receptionId: string, receiptLineId: string, requirements: DocumentKind[],
  errorCode: string, allowSingleLineHeaderCertificate = false,
) {
  const rows = await readReceiptDocuments(tx, receptionId, receiptLineId, allowSingleLineHeaderCertificate, true);
  const missing = requirements.filter(kind => !rows.some(doc => doc.kind === kind));
  if (missing.length) {
    throw new HttpError(409, errorCode,
      "Joignez les documents requis au retour : " + missing.map(kind => receiptSubcontractDocumentLabels[kind]).join(", ") + ".",
      { documentCodes: missing });
  }
  const proof: Array<{ id: string; kind: DocumentKind; sha256: string }> = [];
  for (const kind of requirements) {
    const doc = rows.find(candidate => candidate.kind === kind)!;
    await assertReceiptDocumentIntegrity(doc, receiptSubcontractDocumentLabels[kind], errorCode === "MATERIAL_RECEIPT_DOCUMENTS_REQUIRED" ? "MATERIAL_RECEIPT_DOCUMENT" : "SUBCONTRACT_RETURN_DOCUMENT");
    proof.push({ id: doc.id, kind, sha256: doc.sha256 });
  }
  return proof;
}

export function assertSubcontractReceiptDocuments(tx: Db, receptionId: string, receiptLineId: string, supplierMaterial: boolean) {
  const requirements: DocumentKind[] = supplierMaterial ? supplierDocuments : crpDocuments;
  return assertReceiptDocuments(tx, receptionId, receiptLineId, requirements, "SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED");
}

export function assertTreatmentReceiptDocuments(tx: Db, receptionId: string, receiptLineId: string) {
  return assertReceiptDocuments(tx, receptionId, receiptLineId, treatmentDocuments,
    "SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED", true);
}

export function assertMaterialReceiptDocuments(tx: Db, receptionId: string, receiptLineId: string) {
  return assertReceiptDocuments(tx, receptionId, receiptLineId, materialDocuments,
    "MATERIAL_RECEIPT_DOCUMENTS_REQUIRED", true);
}

export async function assertDraftReceiptCertificate(tx: Db, receptionId: string, orderLineId: string, kind: CertificateKind) {
  const isMaterial = kind === "CERTIFICAT_MATIERE";
  const type = isMaterial ? kind : "AUTRE";
  const label = (isMaterial ? "CCPU:" : "CERTIFICAT_TRAITEMENT:") + orderLineId;
  const { rows } = await tx.query<Document>(
    `SELECT id::text,sha256,size_bytes::text,storage_path,document_type AS kind
     FROM public.reception_fournisseur_documents
     WHERE reception_id=$1::uuid AND reception_line_id IS NULL AND removed_at IS NULL
       AND document_type=$2 AND label=$3
     ORDER BY created_at DESC,id LIMIT 1 FOR SHARE`,
    [receptionId, type, label],
  );
  if (!rows[0]) throw new HttpError(409, "RECEIPT_CERTIFICATE_REQUIRED",
    `Joignez le justificatif « ${receiptSubcontractDocumentLabels[kind]} » de cette ligne avant validation.`,
    { documentCodes: [kind], orderLineId });
  await assertReceiptDocumentIntegrity(rows[0], receiptSubcontractDocumentLabels[kind], "RECEIPT_CERTIFICATE");
}
