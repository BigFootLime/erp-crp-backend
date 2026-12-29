import type { PoolClient } from "pg";
import { SUBCONTRACT_ISSUE_SCOPE } from "./subcontract-issue-scope";
import { HttpError } from "../../utils/httpError";
import { SUBCONTRACT_AUTOCONTROL_ISSUED, type AutocontrolProof } from "../qualite/domain/autocontrol-proof";
import { PAPER_SUBCONTRACT_ISSUE_COMMAND, type PaperDepartureProof } from "./subcontract-paper-proof.repository";

export const SUBCONTRACT_RETURN_VERIFIED = "SUBCONTRACT_RETURN_VERIFIED";

type RecordedReturn = {
  quantityGood?: number;
  quantityIsolated?: number;
  goodAppearanceConfirmed?: boolean;
  requirementsConfirmed?: boolean;
  comment?: string;
  disposition?: "AS_IS" | "SUPPLIER_NC";
  verdict: "CONFORME" | "NON_CONFORME";
  appearance: "OK" | "NOK";
  nonConformityId: string | null;
  measurements?: Array<{ characteristicKey: string; sampleNo: number; valueMm: number }>;
  planMeasurements?: Array<{ characteristicKey: string; sampleNo: number; value: number }>;
};

type ReturnSourceRow = {
  proofScope: string | null;
  requiredOperations: string[] | null;
  originId: string;
  issueId: string;
  issueSequence?: number;
  ofNumber?: string;
  phase?: number;
  issueQuantity?: number;
  transferred: number;
  ofId: number;
  operationId: string;
  quantity: number;
  unit: string;
  lotCode: string;
  wipPredecessorId?: string | null;
  proofs: Array<AutocontrolProof | PaperDepartureProof>;
  recorded?: RecordedReturn;
};

type Queryable = Pick<PoolClient, "query">;

export async function readSubcontractReturnSources(tx: Queryable, lineId: string) {
  const { rows } = await tx.query<ReturnSourceRow>(
    "SELECT b.id::text AS \"originId\", issue.id::text AS \"issueId\",op.of_id::int AS \"ofId\", " +
    "fabrication.numero AS \"ofNumber\",op.phase::int AS phase, " +
    "op.id::text AS \"operationId\",b.quantity::float8,issue.unit,issue.wip_predecessor_id::text AS \"wipPredecessorId\"," +
    "COALESCE(lot.lot_code,'Encours '||fabrication.numero||' · phase '||prev.phase::text) AS \"lotCode\"," +
    "COALESCE((SELECT sum(t.released_quantity) FROM public.production_transfer_batches t " +
    "WHERE t.subcontract_origin_id=b.id),0)::float8 AS transferred, " +
    "issue.qty::float8 AS \"issueQuantity\", (SELECT count(*)::int FROM public.subcontract_work_package_ledger prior " +
    "WHERE prior.package_id=issue.package_id AND prior.event_type='ISSUE' " +
    "AND (prior.created_at,prior.id)<=(issue.created_at,issue.id)) AS \"issueSequence\", " +
    "CASE WHEN paper.idempotency_key IS NOT NULL THEN 'REQUIRED' ELSE scope.response->>'proofScope' END AS \"proofScope\", " +
    "scope.response->'machiningOperationIds' AS \"requiredOperations\", " +
    "COALESCE(evidence.proofs,'[]'::jsonb)||COALESCE(paper.response->'proofs','[]'::jsonb) AS proofs,checked.recorded " +
    "FROM public.reception_subcontract_origins b " +
    "JOIN public.subcontract_work_package_ledger issue ON issue.id=b.issue_event_id AND issue.package_id=b.package_id AND issue.event_type='ISSUE' " +
    "LEFT JOIN public.lots lot ON lot.id=issue.lot_id " +
    "LEFT JOIN public.of_operations prev ON prev.id=issue.wip_predecessor_id " +
    "JOIN public.reception_fournisseur_lignes l ON l.id=b.receipt_line_id " +
    "JOIN public.subcontract_work_package_ledger ret ON ret.id=b.return_event_id AND ret.package_id=b.package_id AND ret.event_type='RETURN' AND ret.lot_id=l.lot_id " +
    "JOIN public.subcontract_work_packages p ON p.id=b.package_id AND p.supplier_order_line_id=l.commande_fournisseur_ligne_id " +
    "JOIN public.of_operations op ON op.id=p.of_operation_id " +
    "JOIN public.ordres_fabrication fabrication ON fabrication.id=op.of_id " +
    "LEFT JOIN LATERAL (SELECT jsonb_agg(ev.new_values->'proof' ORDER BY ev.id) AS proofs FROM public.quality_event_log ev " +
    "WHERE ev.entity_type='CONTROL' AND ev.event_type=$2 AND ev.new_values->>'issueId'=issue.id::text " +
    "AND ev.new_values->>'lotId' IS NOT DISTINCT FROM issue.lot_id::text AND ev.new_values->>'operationId'=op.id::text " +
    "AND ev.new_values->>'wipPredecessorId' IS NOT DISTINCT FROM issue.wip_predecessor_id::text " +
    "AND ev.new_values->'proof'->>'ofId'=op.of_id::text) evidence ON evidence.proofs IS NOT NULL " +
    "LEFT JOIN public.consumable_commands paper ON paper.idempotency_key=issue.id AND paper.command_type=$4 AND paper.of_id=op.of_id " +
    "AND paper.response->>'lotId' IS NOT DISTINCT FROM issue.lot_id::text AND paper.response->>'operationId'=op.id::text " +
    "AND paper.response->>'wipPredecessorId' IS NOT DISTINCT FROM issue.wip_predecessor_id::text " +
    "LEFT JOIN public.consumable_commands scope ON scope.idempotency_key=issue.id AND scope.command_type=$5 AND scope.of_id=op.of_id " +
    "AND scope.response->>'lotId' IS NOT DISTINCT FROM issue.lot_id::text AND scope.response->>'operationId'=op.id::text " +
    "AND scope.response->>'wipPredecessorId' IS NOT DISTINCT FROM issue.wip_predecessor_id::text " +
    "AND scope.response->'quantity'=to_jsonb(issue.qty) AND scope.response->>'unit'=issue.unit " +
    "LEFT JOIN LATERAL (SELECT ev.details AS recorded FROM public.reception_processing_events ev " +
    "WHERE ev.receipt_line_id=b.receipt_line_id AND ev.event_type=$3 AND ev.details->>'sourceIssueId'=issue.id::text " +
    "ORDER BY ev.created_at DESC,ev.id LIMIT 1) checked ON true " +
    "WHERE b.receipt_line_id=$1::uuid AND (evidence.proofs IS NOT NULL OR paper.idempotency_key IS NOT NULL " +
    "OR scope.idempotency_key IS NOT NULL OR EXISTS(SELECT 1 FROM public.articles_traitement tr WHERE tr.article_id=l.article_id)) " +
    "ORDER BY issue.created_at,issue.id",
    [lineId, SUBCONTRACT_AUTOCONTROL_ISSUED, SUBCONTRACT_RETURN_VERIFIED, PAPER_SUBCONTRACT_ISSUE_COMMAND, SUBCONTRACT_ISSUE_SCOPE],
  );
  return rows.map(({ proofScope, requiredOperations, ...source }) => {
    const covered = requiredOperations?.every(id => source.proofs.some(proof => proof.operationId === id)) ?? true;
    let proofStatus: "VERIFIED" | "NOT_APPLICABLE" | "MISSING" | "UNDETERMINED";
    if (source.proofs.length && covered) proofStatus = "VERIFIED";
    else if (proofScope === "NOT_APPLICABLE" && requiredOperations?.length === 0) proofStatus = "NOT_APPLICABLE";
    else if (proofScope === "REQUIRED") proofStatus = "MISSING";
    else proofStatus = "UNDETERMINED";
    return { ...source, proofStatus };
  });
}

type ReturnSource = Awaited<ReturnType<typeof readSubcontractReturnSources>>[number];

export function returnProofBlock(sources: ReturnSource[]) {
  const missing = sources.find(s => s.proofStatus === "MISSING");
  if (missing) return { code: "SUBCONTRACT_RETURN_PROOF_REQUIRED",
    message: `${missing.wipPredecessorId ? "" : "Lot "}${missing.lotCode} · retrouvez l’autocontrôle exigé au départ dans le dossier fournisseur avant de valider le retour.` };
  const unknown = sources.find(s => s.proofStatus === "UNDETERMINED");
  if (unknown) return { code: "SUBCONTRACT_RETURN_PROOF_UNDETERMINED",
    message: `${unknown.wipPredecessorId ? "" : "Lot "}${unknown.lotCode} · faites vérifier par Qualité les justificatifs du départ et la gamme applicable à cette date. Ne recréez pas le départ.` };
  return undefined;
}

export async function assertSubcontractReturnVerified(tx: Queryable, lineId: string, originId?: string) {
  const sources = await readSubcontractReturnSources(tx, lineId);
  const block = returnProofBlock(sources.filter(source => !originId || source.originId === originId));
  if (block) throw new HttpError(409, block.code, block.message);
  if (sources.some(source => (!originId || source.originId === originId) && !source.recorded)) {
    throw new HttpError(409, "SUBCONTRACT_RETURN_CONTROL_REQUIRED",
      "Vérifiez l’aspect du retour de traitement avant de continuer.");
  }
}
