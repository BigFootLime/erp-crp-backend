import { approvedStationLinkSql } from "./station-dossier-documents.sql";
import { validatedOfDocumentsSql } from "./of-dossier-documents.repository";

/** Only reviewed versions, never the latest unapproved upload or PT revision. */
export function frozenStationPlansSql(ofAlias: "b" | "c") {
  return `
    WITH reviewed_plans AS (
      SELECT document,position,true AS from_of
        FROM jsonb_array_elements(${validatedOfDocumentsSql(ofAlias)})
          WITH ORDINALITY AS local_plan(document,position)
       WHERE document->>'role'='PLAN_CLIENT'
    )
    SELECT dv.id::text AS id, d.id::text AS document_id, dv.version_number, d.title AS label, dv.original_name,
           blob.mime_type, blob.size_bytes, blob.sha256,
           ${ofAlias}.piece_technique_version_id::text AS piece_technique_version_id,
           frozen.position, frozen.from_of
      FROM (
        SELECT document,position,from_of FROM reviewed_plans
        UNION ALL
        SELECT document,position,false
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(${ofAlias}.technical_snapshot->'documents') = 'array'
                 THEN ${ofAlias}.technical_snapshot->'documents' ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS pt_plan(document, position)
          WHERE NOT EXISTS (SELECT 1 FROM reviewed_plans)
      ) frozen
      JOIN public.ged_document_versions dv ON dv.id::text = frozen.document->>'version_id'
      JOIN public.ged_documents d ON d.id = dv.document_id AND d.id::text = frozen.document->>'id'
      JOIN public.ged_blobs blob ON blob.id = dv.blob_id AND blob.sha256 = frozen.document->>'sha256'
      JOIN public.ged_upload_sessions scan ON scan.id = dv.upload_session_id
       AND scan.scan_status = 'clean' AND scan.quarantine_status = 'released'
     WHERE (frozen.document->>'role' = 'PLAN_CLIENT'
            OR (NOT frozen.from_of AND frozen.document->>'role' IN ('PLAN','TECHNICAL_DRAWING')))
       AND d.class_key = 'PLAN_CLIENT' AND d.archived_at IS NULL
       AND ${ofAlias}.piece_technique_version_id IS NOT NULL
       AND ${ofAlias}.technical_snapshot_sha256 IS NOT NULL
       AND dv.status IN ('APPLICABLE', 'OBSOLETE')
       AND (
         (NOT frozen.from_of AND EXISTS (
           SELECT 1 FROM public.ged_document_links link
            WHERE link.document_id = d.id AND link.entity_type = 'PIECE_TECHNIQUE_VERSION'
              AND link.entity_id = ${ofAlias}.piece_technique_version_id::text
              AND link.link_role IN ('PLAN_CLIENT','PLAN','TECHNICAL_DRAWING')
         ))
         OR (frozen.from_of AND ${approvedStationLinkSql(ofAlias)})
       )
  `;
}
