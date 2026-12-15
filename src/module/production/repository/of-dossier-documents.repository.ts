import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";

type Tx = Pick<PoolClient, "query">;
type Parent = { entity_type: string; entity_id: string };
export type OfDossierDocument = {
  id: string; version_id: string; role: string; link_role: string | null;
  code: string; version_number: number; title: string; original_name: string; mime_type: string; sha256: string;
};

export function isOfDocumentParent(link: Parent) {
  return ["OF", "ORDRE_FABRICATION", "ORDRE-FABRICATION"].includes(link.entity_type)
    && /^[1-9]\d*$/.test(link.entity_id);
}

// Only the OF's own technical uploads. Generated records have neither an upload
// session nor a user dossier role. Execution photos, readings and NC stay out.
const technicalUpload = `
  FROM public.ged_document_links l
  JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL
  JOIN public.ged_document_versions v ON v.document_id=d.id AND v.id=d.current_version_id
  JOIN public.ged_blobs b ON b.id=v.blob_id
  JOIN public.ged_upload_sessions scan ON scan.id=v.upload_session_id AND scan.document_id=d.id
    AND scan.scan_status='clean' AND scan.quarantine_status='released'
    AND scan.sha256=b.sha256 AND scan.mime_type=b.mime_type AND scan.size_bytes=b.size_bytes
  WHERE l.entity_type IN ('OF','ORDRE_FABRICATION','ORDRE-FABRICATION')
    AND d.class_key IN ('PLAN_CLIENT','GAMME_DOC','PROGRAMME_CN','FICHE_REGLAGE','PLAN_CONTROLE',
                        'MODELE_3D','MASTERCAM','OF_DOSSIER')
    AND (l.link_role IS NULL OR l.link_role IN ('DOSSIER_OF','DOCUMENT','PLAN_CLIENT','PLAN_FABRICATION',
      'GAMME_DOC','PROGRAMME_CN','FICHE_REGLAGE','PLAN_CONTROLE','MODELE_3D','MASTERCAM','OF_DOSSIER'))`;

export async function readCurrentOfDocuments(tx: Tx, ofId: number) {
  const result = await tx.query<OfDossierDocument>(`
    SELECT d.id::text, v.id::text AS version_id, d.code, v.version_number, d.title, v.original_name, b.mime_type, b.sha256, l.link_role,
           CASE WHEN d.class_key='GAMME_DOC' AND l.link_role='PLAN_FABRICATION' THEN 'PLAN_FABRICATION'
                ELSE d.class_key END AS role
    ${technicalUpload}
      AND l.entity_id=$1::text AND v.status='APPLICABLE'
      AND NOT EXISTS (SELECT 1 FROM public.ged_document_links other
        WHERE other.document_id=d.id AND (other.entity_type NOT IN ('OF','ORDRE_FABRICATION','ORDRE-FABRICATION')
          OR other.entity_id<>l.entity_id))
    ORDER BY v.published_at DESC NULLS LAST, v.created_at DESC, v.id DESC, l.link_role ASC NULLS LAST`, [String(ofId)]);
  return result.rows;
}

const changedDocument = "Document technique de l’OF ";
export const pendingOfDocumentReview = (reason: string | null) => reason?.startsWith(changedDocument) === true;

// Called inside the GED transaction after changing the current version. The
// publication/retirement event records the actor, version and returned decision.
export async function reopenOfForDocument(
  tx: Tx, versionId: string, target: "APPLICABLE" | "OBSOLETE",
  checkParent?: (parent: Parent) => Promise<unknown>,
) {
  const row = (await tx.query<Parent & { code: string; version_number: number; shared: boolean }>(`
    SELECT l.entity_type,l.entity_id,d.code,v.version_number,
           EXISTS (SELECT 1 FROM public.ged_document_links other
             WHERE other.document_id=d.id AND (other.entity_type NOT IN ('OF','ORDRE_FABRICATION','ORDRE-FABRICATION')
               OR other.entity_id<>l.entity_id)) AS shared
    ${technicalUpload} AND v.id=$1::uuid AND v.status=$2`, [versionId, target])).rows[0];
  if (!row || !isOfDocumentParent(row)) return null;
  if (checkParent) await checkParent({ entity_type: row.entity_type, entity_id: row.entity_id });
  if (row.shared) throw new HttpError(409, "OF_DOCUMENT_SHARED",
    "Ce document est partagé. Ajoutez une pièce propre à cet OF avant de modifier son dossier.");
  const ofId = Number(row.entity_id);
  if (!Number.isSafeInteger(ofId)) throw new HttpError(404, "OF_NOT_FOUND", "Ordre de fabrication introuvable.");
  // Separate statements are intentional: if a concurrent visa commits while we
  // wait, READ COMMITTED must see the newly inserted validation. NO KEY UPDATE
  // is compatible with the KEY SHARE already taken when attaching a new file.
  const locked = (await tx.query<{ editable: boolean }>(`
    SELECT (statut::text IN ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE')
      AND technical_readiness='VALIDATED' AND technical_snapshot_sha256 IS NOT NULL) AS editable
    FROM public.ordres_fabrication WHERE id=$1 FOR NO KEY UPDATE`, [ofId])).rows[0];
  if (!locked?.editable) return null;
  const change = target === "OBSOLETE" ? "REMOVED" : row.version_number > 1 ? "REPLACED" : "ADDED";
  const wording = { ADDED: "ajouté", REPLACED: "remplacé", REMOVED: "retiré" }[change];
  const reason = `${changedDocument}${wording} (${row.code}, version ${row.version_number}). Revalidez le dossier.`;
  const invalidated = (await tx.query<{ id: string }>(`
    UPDATE public.of_dossier_validations SET invalidated_at=clock_timestamp(), invalidation_reason=$2
     WHERE of_id=$1 AND invalidated_at IS NULL
       AND ($3::boolean OR NOT COALESCE(evidence->'ofDocuments','[]'::jsonb)
         @> jsonb_build_array(jsonb_build_object('version_id',$4::text)))
    RETURNING id::text`, [ofId, reason, target === "OBSOLETE", versionId])).rows[0];
  return { of_id: ofId, change, invalidated_validation_id: invalidated?.id ?? null };
}

export function validatedOfDocumentsSql(alias: "b" | "c" | "o") {
  const id = alias === "o" ? "o.id" : `${alias}.of_id`;
  // Until a new visa, keep the last reviewed set for work already under way.
  // Never look through an intervening validation or into a newer PT revision.
  return `COALESCE((SELECT CASE WHEN dv.evidence->>'ofDocumentRevision'=${alias}.piece_technique_version_id::text
      AND jsonb_typeof(dv.evidence->'ofDocuments')='array' THEN dv.evidence->'ofDocuments' END
    FROM public.of_dossier_validations dv WHERE dv.of_id=${id}
    ORDER BY (dv.invalidated_at IS NULL) DESC, dv.decided_at DESC, dv.id DESC LIMIT 1),'[]'::jsonb)`;
}
