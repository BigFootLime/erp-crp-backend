import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";

export const SUBCONTRACT_PLAN_LINK = "PLAN_SOUS_TRAITANCE";

type Db = Pick<PoolClient, "query">;
export type FrozenSubcontractPlan = {
  documentId: string;
  versionId: string;
  pieceVersionId: string;
  sha256: string;
  filename: string;
};

export async function readSubcontractPlanTx(tx: Db, input: {
  pieceVersionId: string;
  versionId: string;
  frozenSha256?: string;
}): Promise<FrozenSubcontractPlan & { storageKey: string }> {
  const plan = (await tx.query<FrozenSubcontractPlan & { storageKey: string }>(
    `SELECT d.id::text AS "documentId", v.id::text AS "versionId", $1::text AS "pieceVersionId",
       b.sha256, v.original_name AS filename, b.storage_key AS "storageKey"
     FROM public.ged_document_versions v
     JOIN public.ged_documents d ON d.id=v.document_id
     JOIN public.ged_blobs b ON b.id=v.blob_id
     JOIN public.ged_upload_sessions scan ON scan.id=v.upload_session_id
     JOIN public.ged_document_links link ON link.document_id=d.id
       AND link.entity_type='PIECE_TECHNIQUE_VERSION' AND link.entity_id=$1::text AND link.link_role=$4
     WHERE v.id=$2::uuid AND d.class_key='PLAN_CLIENT' AND d.archived_at IS NULL
       AND b.mime_type='application/pdf' AND scan.document_id=d.id AND scan.sha256=b.sha256
       AND scan.mime_type=b.mime_type AND scan.size_bytes=b.size_bytes
       AND scan.scan_status='clean' AND scan.quarantine_status='released'
       AND (($3::text IS NULL AND v.status='APPLICABLE' AND d.current_version_id=v.id)
         OR ($3::text=b.sha256 AND v.status IN ('APPLICABLE','OBSOLETE')))`,
    [input.pieceVersionId, input.versionId, input.frozenSha256 ?? null, SUBCONTRACT_PLAN_LINK],
  )).rows[0];
  if (!plan) throw new HttpError(409, "SUBCONTRACT_PLAN_UNAVAILABLE",
    "Joignez un PDF de sous-traitance applicable et vérifié pour l’indice exact de cette prestation.");
  return plan;
}
