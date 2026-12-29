import { validatedOfDocumentsSql } from "./of-dossier-documents.repository";

/** Same OF, unique live GED parent, same approved bytes and same link role.
 * A replacement can make the version OBSOLETE before the next OF visa.
 * Do not consult the current GED version, a draft, or an earlier OF revision. */
export function approvedStationLinkSql(ofAlias: "b" | "c") {
  return `
    d.archived_at IS NULL
    AND d.class_key IN ('PLAN_CLIENT','GAMME_DOC','FICHE_REGLAGE','PLAN_CONTROLE','OF_DOSSIER')
    AND dv.version_number::text = frozen.document->>'version_number'
    AND scan.document_id = d.id AND scan.sha256 = blob.sha256
    AND scan.mime_type = blob.mime_type AND scan.size_bytes = blob.size_bytes
    AND frozen.document->>'mime_type' = blob.mime_type
    AND blob.mime_type IN ('application/pdf','image/png','image/jpeg')
    AND blob.size_bytes > 0 AND blob.size_bytes <= 52428800
    AND (SELECT count(*) FROM public.ged_document_links single_parent WHERE single_parent.document_id = d.id) = 1
    AND EXISTS (
      SELECT 1 FROM public.ged_document_links link
      WHERE link.document_id = d.id
        AND link.entity_type IN ('OF','ORDRE_FABRICATION','ORDRE-FABRICATION')
        AND link.entity_id = ${ofAlias}.of_id::text
        AND link.link_role IS NOT DISTINCT FROM (frozen.document->>'link_role')
        AND (link.link_role IS NULL OR link.link_role IN ('DOSSIER_OF','DOCUMENT','PLAN_CLIENT','PLAN_FABRICATION',
          'GAMME_DOC','FICHE_REGLAGE','PLAN_CONTROLE','OF_DOSSIER'))
        AND frozen.document->>'role' = CASE
          WHEN d.class_key='GAMME_DOC' AND link.link_role='PLAN_FABRICATION' THEN 'PLAN_FABRICATION'
          ELSE d.class_key END
    )`;
}

/** Only read-only, displayable attachments from the signed dossier. Never
 * expose programs, native CAM files, stock, price, paths or technical JSON. */
export function stationOfDocumentsSql() {
  return `
    SELECT dv.id::text AS id, d.id::text AS document_id, frozen.document->>'title' AS label, dv.original_name,
           frozen.document->>'role' AS role, dv.version_number, frozen.position,
           blob.mime_type, blob.size_bytes, blob.sha256
    FROM jsonb_array_elements(${validatedOfDocumentsSql("b")}) WITH ORDINALITY AS frozen(document, position)
    JOIN public.ged_document_versions dv ON dv.id::text = frozen.document->>'version_id'
    JOIN public.ged_documents d ON d.id = dv.document_id AND d.id::text = frozen.document->>'id'
    JOIN public.ged_blobs blob ON blob.id = dv.blob_id AND blob.sha256 = frozen.document->>'sha256'
    JOIN public.ged_upload_sessions scan ON scan.id = dv.upload_session_id
      AND scan.scan_status = 'clean' AND scan.quarantine_status = 'released'
    WHERE b.piece_technique_version_id IS NOT NULL AND b.technical_snapshot_sha256 IS NOT NULL
      AND dv.status IN ('APPLICABLE', 'OBSOLETE')
      AND ${approvedStationLinkSql("b")}`;
}
