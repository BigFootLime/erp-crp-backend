import { stationOfDocumentsSql } from "./station-dossier-documents.sql";
import { frozenStationPlansSql } from "./station-plan.sql";
import type { Pool } from "pg";
import pool from "../../../config/database";
import { activeOfOperationSql } from "./active-of-operation.sql";
import { APPROVED_INSPECTION_FROM_SQL } from "./imported-inspection.sql";

export type OperationDocument = {
  source: "GENERATED" | "IMPORTED";
  id: string;
  sha256: string;
  version_id: string;
  mime_type: string;
  original_name: string;
};

type InspectionRow = {
  imports: number;
  applicable: OperationDocument[];
  generated: OperationDocument | null;
};

/** Resolve the same evidence as preparation, at open time. A withdrawn or
 * ambiguous import is not permission to switch back to another document. */
export async function repoOperationInspection(
  ofId: number, operationId: string, reader: Pick<Pool, "query"> = pool,
): Promise<InspectionRow | null> {
  const { rows } = await reader.query<InspectionRow>(`
    SELECT
      (SELECT count(*)::int FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'preparation_evidence'->'documents','[]')) d
        WHERE d->>'role'='FICHE_AUTOCONTROLE') AS imports,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'source','IMPORTED', 'id', idoc.id, 'version_id', iv.id,
        'sha256',ib.sha256,'original_name',iv.original_name,'mime_type',ib.mime_type
      )) ${APPROVED_INSPECTION_FROM_SQL}), '[]'::jsonb) AS applicable,
      (SELECT jsonb_build_object(
        'source','GENERATED','id',s.id,'version_id',s.id,'sha256',s.pdf_sha256,
        'mime_type','application/pdf','original_name','Autocontrôle ' || o.numero || '.pdf'
       ) FROM public.of_self_inspection_sheets s
       WHERE s.of_id=o.id AND s.id::text=o.technical_preparation->>'self_inspection_sheet_id'
         AND s.state='READY' AND s.piece_technique_version_id=o.piece_technique_version_id
         AND (s.snapshot->'of'->>'quantite_lancee')::numeric=o.quantite_lancee
         AND s.snapshot#>>'{of,id}'=o.id::text AND s.snapshot#>>'{version,id}'=o.piece_technique_version_id::text
         AND s.snapshot#>>'{plan,id}'=s.quality_plan_id::text AND s.quality_plan_id::text=COALESCE(
           o.technical_snapshot#>>'{preparation_evidence,quality_plan,id}',o.technical_preparation#>>'{execution_quality,quality_plan,id}')
         AND s.pdf IS NOT NULL AND length(s.pdf_sha256)=64) AS generated
    FROM public.of_operations op
    JOIN public.ordres_fabrication o ON o.id=op.of_id
    WHERE o.id=$1 AND op.id=$2::uuid AND ${activeOfOperationSql("op")}
      AND op.status::text NOT IN ('CANCELLED','OBSOLETE') AND o.technical_readiness='VALIDATED'
      AND o.piece_technique_version_id IS NOT NULL AND o.technical_snapshot_sha256 IS NOT NULL
  `,[ofId,operationId]);
  return rows[0] ?? null;
}


/** Same reviewed OF links and frozen plan versions as the tablet. The
 * selected operation belongs to the active route of the requested order. */
export async function repoOperationFiles(
  ofId: number, operationId: string, reader: Pick<Pool, "query"> = pool,
) {
  const { rows }=await reader.query<{ files: Record<string,unknown>[] }>(`
    SELECT COALESCE((SELECT jsonb_agg(to_jsonb(src) ORDER BY src.position) FROM (
      SELECT plan.id,plan.document_id,plan.version_number,plan.label,plan.original_name,'PLAN_CLIENT' AS role,
        plan.mime_type,plan.size_bytes,plan.sha256,plan.position
      FROM (${frozenStationPlansSql("b")}) plan
      UNION ALL
      SELECT doc.id,doc.document_id,doc.version_number,doc.label,doc.original_name,doc.role,
        doc.mime_type,doc.size_bytes,doc.sha256,doc.position
      FROM (${stationOfDocumentsSql()}) doc WHERE doc.role<>'PLAN_CLIENT'
    ) src), '[]'::jsonb) AS files
    FROM (
      SELECT o.id AS of_id, o.technical_snapshot, o.piece_technique_version_id, o.technical_snapshot_sha256
      FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
      WHERE o.id=$1 AND op.id=$2::uuid AND ${activeOfOperationSql("op")}
        AND op.status::text NOT IN ('CANCELLED','OBSOLETE') AND o.technical_readiness='VALIDATED'
    ) b`,[ofId,operationId]);
  return rows[0]?.files ?? null;
}
