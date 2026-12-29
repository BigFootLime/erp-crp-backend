export const SUBCONTRACT_ISSUE_SCOPE = "SUBCONTRACT_ISSUE_AUTOCONTROL_SCOPE";

// Only infer a missing machining requirement from the frozen route at dispatch.
// A historic line without that scope must never acquire it on receipt.
export function pinnedCrpSubcontractSql(lineId: string, operationId: string) {
  return `EXISTS(SELECT 1 FROM public.subcontract_purchase_origins pinned
    JOIN public.ordres_fabrication ord ON ord.id=pinned.of_id
    JOIN public.of_operations phase ON phase.id=pinned.operation_id AND phase.of_id=ord.id
    WHERE pinned.line_id=${lineId} AND pinned.operation_id=${operationId}
      AND pinned.preparation_snapshot->>'materialProvider'='CRP'
      AND pinned.preparation_snapshot#>>'{plan,pieceVersionId}'=ord.piece_technique_version_id::text
      AND pinned.preparation_snapshot#>>'{plan,sha256}' ~ '^[0-9a-f]{64}$'
      AND nullif(pinned.preparation_snapshot#>>'{plan,versionId}','') IS NOT NULL)`;
}
