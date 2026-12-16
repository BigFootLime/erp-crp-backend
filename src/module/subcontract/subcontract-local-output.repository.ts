import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import { roleHasCommandeFournisseurCapability } from "../commande-fournisseur/domain/commande-fournisseur-rbac";
import { roleHasOfCapability } from "../production/domain/of-rbac";
import { roleHasProductionExecutionCapability } from "../production/domain/production-execution";
import { issueOfficialEvidenceSql } from "./subcontract-creation-options.sql";

type Db = Pick<PoolClient, "query">;

export type LocalOutputReview = {
  package_id: string;
  operation_id: string;
  of_id: number;
  phase: number;
  row_version: number;
  qty_good: number;
};

export function canReviewLocalOutput(role: string | null | undefined) {
  return roleHasProductionExecutionCapability(role, "correct")
    && roleHasCommandeFournisseurCapability(role, "create")
    && roleHasOfCapability(role, "operate");
}

// No reopening on a simple status mismatch, after any external custody, or
// for a terminal operation whose goods could already count towards the OF.
export async function reviewableLocalOutput(tx:Db, packageId:string, lock=false) {
  const available=await tx.query(
    "SELECT to_regprocedure('public.subcontract_local_output_reviewed(uuid)') IS NOT NULL AS installed");
  if (!available.rows[0]?.installed) return null;
  const result = await tx.query<LocalOutputReview & {declaration_id:string}>(`
    SELECT w.id AS package_id, w.row_version, op.id AS operation_id, op.phase::int, o.id::int AS of_id,
      d.id AS declaration_id, d.qty_good::float8 AS qty_good
    FROM public.subcontract_work_packages w
    JOIN public.commande_fournisseur_ligne l ON l.id=w.supplier_order_line_id
      AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE' AND l.quantite=w.qty_planned AND COALESCE(l.qty_annulee,0)=0
    JOIN public.commande_fournisseur cf ON cf.id=l.commande_id AND cf.statut IN ('ENVOYEE','ACCUSE_RECU')
    JOIN public.of_operations op ON op.id=w.of_operation_id AND op.status='DONE' AND op.of_id=l.of_id
    JOIN public.ordres_fabrication o ON o.id=op.of_id AND o.statut='EN_COURS' AND o.quantite_bonne=0
    JOIN public.subcontract_purchase_origins src ON src.line_id=l.id AND src.of_id=o.id AND src.operation_id=op.id
      AND src.preparation_snapshot->>'materialProvider' IS DISTINCT FROM 'SUPPLIER'
    JOIN public.pieces_techniques_operations phase ON phase.id=op.source_piece_operation_id AND phase.type_operation='SOUS_TRAITANCE'
    JOIN public.production_quantity_declarations d ON d.operation_id=op.id AND d.of_id=op.of_id
    JOIN public.production_pointages p ON p.id=d.pointage_id AND p.of_id=d.of_id AND p.operation_id=d.operation_id
      AND p.status='DONE' AND p.end_ts IS NOT NULL
    JOIN LATERAL (${issueOfficialEvidenceSql}) proof ON proof.id=w.ged_evidence_document_id
    WHERE w.id=$1::uuid AND w.status='SENT' AND w.billing_mode='PER_PIECE'
      AND w.closed_at IS NULL AND op.started_at IS NOT NULL AND op.ended_at IS NOT NULL
      AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      AND COALESCE((SELECT NULLIF(value->>'type_operation','') FROM jsonb_array_elements(
           COALESCE(o.technical_snapshot->'operations','[]'::jsonb)) WHERE value->>'phase'=op.phase::text LIMIT 1),'SOUS_TRAITANCE')='SOUS_TRAITANCE'
      AND d.compensates_id IS NULL AND d.non_conformity_id IS NULL
      AND d.qty_good>0 AND d.qty_good=w.qty_planned AND d.qty_scrap=0 AND d.qty_rework=0 AND d.qty_pending_control=0
      AND d.qty_good=trunc(d.qty_good) AND d.qty_good<=o.quantite_lancee
      AND NOT EXISTS (SELECT 1 FROM public.production_quantity_declarations x WHERE
          (x.operation_id=op.id AND x.id<>d.id) OR x.compensates_id=d.id)
      AND NOT EXISTS (SELECT 1 FROM public.production_pointages x WHERE x.operation_id=op.id AND x.end_ts IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.subcontract_work_package_ledger g WHERE g.package_id=w.id)
      AND NOT EXISTS (SELECT 1 FROM public.reception_subcontract_origins r WHERE r.package_id=w.id)
      AND NOT EXISTS (SELECT 1 FROM public.reception_fournisseur_lignes r WHERE r.commande_fournisseur_ligne_id=l.id)
      AND NOT EXISTS (SELECT 1 FROM public.subcontract_operation_completions sc WHERE sc.operation_id=op.id)
      AND NOT EXISTS (SELECT 1 FROM public.subcontract_work_packages s WHERE s.of_operation_id=op.id AND s.id<>w.id)
      AND NOT EXISTS (SELECT 1 FROM public.production_transfer_batches b WHERE b.operation_id=op.id OR b.successor_operation_id=op.id)
      AND NOT EXISTS (SELECT 1 FROM public.of_receipts r WHERE r.of_id=o.id)
      AND NOT EXISTS (SELECT 1 FROM public.production_material_debits b WHERE b.declaration_id=d.id)
      AND NOT EXISTS (SELECT 1 FROM public.quality_control q WHERE q.of_id=op.of_id AND (q.operation_id IS NULL OR q.operation_id=op.id))
      AND NOT EXISTS (SELECT 1 FROM public.of_quality_logs q WHERE q.of_id=o.id AND (q.of_operation_id IS NULL OR q.of_operation_id=op.id))
      AND NOT EXISTS (SELECT 1 FROM public.quality_release_decision q WHERE (q.object_type='OF' AND q.object_id=o.id::text)
        OR (q.object_type='OF_OPERATION' AND q.object_id=op.id::text))
      AND EXISTS (SELECT 1 FROM public.of_operations later WHERE later.of_id=o.id AND later.phase>op.phase
        AND later.revision_id IS NOT DISTINCT FROM op.revision_id)
      AND NOT EXISTS (SELECT 1 FROM public.of_operations later WHERE later.of_id=o.id AND later.phase>op.phase AND
        (later.status<>'TODO' OR later.started_at IS NOT NULL OR later.ended_at IS NOT NULL OR
          EXISTS(SELECT 1 FROM public.production_quantity_declarations later_d WHERE later_d.operation_id=later.id)))
    ${lock ? "FOR UPDATE OF w,l,cf,op,o,p" : ""}`, [packageId]);
  return result.rows.length===1 ? result.rows[0] : null;
}

export async function requireLocalOutputReview(tx:Db, declarationId:string, review:LocalOutputReview) {
  const current=await reviewableLocalOutput(tx,review.package_id,true);
  if (!current || current.declaration_id!==declarationId || current.of_id!==review.of_id ||
      current.operation_id!==review.operation_id || current.phase!==review.phase ||
      current.row_version!==review.row_version || current.qty_good!==review.qty_good) {
    throw new HttpError(409,"SUBCONTRACT_REVIEW_CHANGED",
      "Le bon, la déclaration ou les mouvements ont changé. Actualisez le dossier avant de le vérifier.");
  }
  return {review:"SUBCONTRACT_VOID_LOCAL_V1" as const, ...review};
}

export async function reopenReviewedOperation(tx:Db, review:LocalOutputReview) {
  const reopened=await tx.query(`UPDATE public.of_operations op SET status='RUNNING', ended_at=NULL, updated_at=now()
    WHERE op.id=$1::uuid AND op.of_id=$2 AND op.status='DONE' AND public.subcontract_local_output_reviewed(op.id)
      AND EXISTS (SELECT 1 FROM public.production_operation_quantities q WHERE q.operation_id=op.id
        AND q.good=0 AND q.scrap=0 AND q.rework=0 AND q.pending=0)
    RETURNING op.id`, [review.operation_id,review.of_id]);
  if (reopened.rowCount!==1) throw new HttpError(409,"SUBCONTRACT_REVIEW_INCOMPLETE",
    "La vérification de la compensation a échoué. La phase et les quantités sont restées inchangées.");
}
