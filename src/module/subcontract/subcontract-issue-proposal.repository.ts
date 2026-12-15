import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import {
  assertMaterialOperationStartTx, readOperationReadinessTx, usesOperationReadiness, type OperationInputEvidence,
} from "../production/repository/operation-readiness.repository";
import { isSubcontractPackageEligible } from "./subcontract-package-policy";
import { isSubcontractPieceUnit } from "./subcontract-procurement.domain";
import {
  blockIssue, completeIssueProposal, issuePath, materialIssueSources,
  type IssueEvidence, type IssueProposal, type IssueSource, type IssueUsage,
} from "./subcontract-issue-proposal";

type IssuePackage = {
  billing_mode?: "FLAT_FEE" | "PER_PIECE";
  id: string; of_operation_id: string; supplier_order_line_id: string; qty_planned: number | string; unit: string; status: string;
};
type IssueContext = {
  operation_status: string;
  flat_fee_max_qty?: number;
  of_id: number; of_number: string; phase: number; label: string;
  type: string; statut_ligne: string; order_status: string;
  supplier_material: boolean; material_origin_id: string | null; attached: boolean; line_qty: number;
};

async function treatmentSources(
  tx: PoolClient, ofId: number, evidence: IssueEvidence, edges: Map<string, Set<string>>, pin: string | null,
) {
  const returns = new Map(evidence.external.filter(flow => flow.ofId === ofId && edges.has(flow.operationId))
    .flatMap(flow => flow.returns.map(item => [item.id, item] as const)));
  const origins = new Map<string, string | null>();
  if (returns.size) {
    // A single TR may group multiple issues, possibly from different packages.
    // Allocate only the release of the specific receipt origin and OF.
    const { rows } = await tx.query<{ id: string; root: string | null }>(`
      SELECT r.id::text, COALESCE(src.material_origin_id, issue.lot_id)::text AS root
        FROM public.reception_subcontract_origins r
        JOIN public.subcontract_work_packages p ON p.id=r.package_id
        JOIN public.of_operations op ON op.id=p.of_operation_id AND op.of_id=$2
        JOIN public.subcontract_work_package_ledger issue
          ON issue.id=r.issue_event_id AND issue.package_id=p.id AND issue.event_type='ISSUE'
        LEFT JOIN public.subcontract_purchase_origins src ON src.line_id=p.supplier_order_line_id
          AND src.operation_id=op.id AND src.of_id=op.of_id
       WHERE r.id=ANY($1::uuid[])`, [[...returns.keys()], ofId]);
    for (const row of rows) origins.set(row.id, row.root);
  }
  const sources = new Map<string, IssueSource>();
  const ambiguous = new Set<string>();
  function add(operation: string, lot: string, quantity: number, root: string | null) {
    if (quantity <= 0 || (pin && pin !== root)) return;
    const previous = sources.get(lot);
    if (previous && (previous.root !== root || previous.operation !== operation)) ambiguous.add(lot);
    sources.set(lot, { operation, lot, quantity: (previous?.quantity ?? 0) + quantity, root, kind: "TREATMENT" });
  }
  for (const t of evidence.transfers) {
    if (!edges.get(t.operation_id)?.has(t.successor_operation_id)) continue;
    const item = returns.get(t.subcontract_origin_id);
    if (item?.operationId !== t.operation_id || !origins.has(item.id)) continue;
    add(t.operation_id, item.lotId, t.effective, origins.get(item.id) ?? null);
  }
  for (const t of evidence.supplierTransfers) {
    if (edges.get(t.operation_id)?.has(t.successor_operation_id)) add(t.operation_id, t.lot_id, t.effective, null);
  }
  return [...sources.values()].filter(s => !ambiguous.has(s.lot));
}

async function operationEvidence(tx: PoolClient, ofId: number, operationId: string, writing: boolean) {
  const captured: { data?: IssueEvidence } = {};
  const observer: OperationInputEvidence = { operationId, observe(data) { captured.data = data; } };
  if (writing) {
    const checked = await assertMaterialOperationStartTx(tx, ofId, operationId, undefined, undefined, undefined, false, observer);
    return { operation: checked?.operation, evidence: captured.data };
  }
  if (!await usesOperationReadiness(tx, ofId)) return {};
  const current = await readOperationReadinessTx(tx, ofId, undefined, undefined, observer);
  return { operation: current.operations.find(op => op.id === operationId), evidence: captured.data };
}

/** The GET only suggests. A POST always recomputes after locking the planning
 * revision, the package and line, and the OF through the normal start gate. */
export async function readIssueProposalTx(
  tx: PoolClient, p: IssuePackage, writing: boolean, flowInstalled: boolean,
): Promise<IssueProposal> {
  const row = (await tx.query<IssueContext>(`
    SELECT op.of_id::int, o.numero AS of_number, op.phase::int, op.designation AS label, op.status AS operation_status,
      l.type, l.statut_ligne, cf.statut AS order_status,
      GREATEST(0,l.quantite-COALESCE(l.qty_annulee,0))::float8 AS line_qty,
      CASE WHEN l.quantite=1 AND $3::boolean THEN public.subcontract_flat_fee_limit(l.id,op.id)::float8
           ELSE 0 END AS flat_fee_max_qty,
      src.material_origin_id::text, src.preparation_snapshot->>'materialProvider'='SUPPLIER' AS supplier_material,
      (l.of_id=op.of_id AND src.operation_id=op.id AND src.of_id=op.of_id) AS attached
      FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id
      JOIN public.commande_fournisseur_ligne l ON l.id=$2::uuid
      JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
      LEFT JOIN public.subcontract_purchase_origins src ON src.line_id=l.id
     WHERE op.id=$1::uuid`, [p.of_operation_id, p.supplier_order_line_id, !writing && p.billing_mode !== "FLAT_FEE"])).rows[0];
  if (!row) throw new HttpError(409, "SUBCONTRACT_ROUTE_INVALID", "Vérifiez la ligne fournisseur et la phase de l’OF.");
  const usage = (await tx.query<IssueUsage>(`
    SELECT e.lot_id::text, e.wip_predecessor_id::text, src.material_origin_id::text, sum(e.qty)::float8 AS qty,
           COALESCE(sum(e.qty) FILTER (WHERE e.package_id=$2::uuid),0)::float8 AS package_qty
      FROM public.subcontract_work_package_ledger e
      JOIN public.subcontract_work_packages p ON p.id=e.package_id
      LEFT JOIN public.subcontract_purchase_origins src ON src.line_id=p.supplier_order_line_id
     WHERE p.of_operation_id=$1::uuid AND e.event_type='ISSUE'
     GROUP BY e.lot_id,e.wip_predecessor_id,src.material_origin_id`, [p.of_operation_id, p.id])).rows;
  const planned = p.billing_mode === "FLAT_FEE"
    ? (row.line_qty === 1 ? Number(p.qty_planned) : 0)
    : Math.min(row.line_qty, Number(p.qty_planned));
  const proposal: IssueProposal = {
    of_id: row.of_id, of_number: row.of_number, operation_id: p.of_operation_id, phase: row.phase, label: row.label,
    unit: p.unit, predecessors: [], validated_qty: 0, issued_qty: usage.reduce((sum, u) => sum + u.qty, 0),
    remaining_qty: Math.max(0, planned - usage.reduce((sum, u) => sum + u.package_qty, 0)),
    available_qty: 0, suggested_qty: 0, origins: [], blocker: null,
    ...(row.flat_fee_max_qty ? { flat_fee_max_qty: row.flat_fee_max_qty } : {}),
  };
  if (!flowInstalled) return blockIssue(proposal, "SUBCONTRACT_FLOW_NOT_INSTALLED", "Le suivi de l’encours n’est pas disponible.");
  if (!row.attached || !isSubcontractPackageEligible({ ...row, status: p.status }))
    return blockIssue(proposal, "SUBCONTRACT_PACKAGE_NOT_ELIGIBLE", "Vérifiez la commande envoyée et la phase liée à sa ligne.");
  if (row.supplier_material) return blockIssue(proposal, "SUBCONTRACT_SUPPLIER_DISPATCH_NOT_REQUIRED",
    "Le sous-traitant fournit la matière. Réceptionnez directement les pièces et leurs justificatifs.");
  if (!isSubcontractPieceUnit(p.unit)) return blockIssue(proposal, "SUBCONTRACT_PIECE_UNIT_REQUIRED",
    "Cette phase doit compter les pièces sans conversion de poids ou de longueur.");
  try {
    const { operation, evidence } = await operationEvidence(tx, row.of_id, p.of_operation_id, writing);
    const path = evidence && issuePath(evidence, p.of_operation_id);
    if (!operation || !evidence || !path)
      return blockIssue(proposal, "SUBCONTRACT_ROUTE_INVALID", "Vérifiez les opérations actives et les liens de cette phase.");
    proposal.predecessors = evidence.operations.filter(op => evidence.upstream.some(pred => pred.id === op.id))
      .map(({ id, phase, label }) => ({ id, phase, label }));
    if (evidence.upstream.length) {
      // The gate already deducts processed pieces. Restore them once before
      // deducting all ISSUE events, including those already returned or sorted.
      proposal.validated_qty = Math.max(0, Math.floor(Math.min(
        operation.availableQuantity + operation.processedQuantity,
        ...evidence.upstream.map(pred => pred.requireTransfer ? pred.transferred : pred.good),
      )));
    }
    if (proposal.remaining_qty < 1)
      return blockIssue(proposal, "SUBCONTRACT_OVER_ISSUE", "La quantité du dossier a déjà été envoyée.");
    if (row.operation_status === "DONE" && proposal.issued_qty === 0)
      return blockIssue(proposal, "OPERATION_NOT_READY",
        "Phase clôturée sur l’OF sans départ enregistré. Vérifiez les quantités déclarées sur la phase avant de corriger le dossier. Aucun nouvel envoi possible.");
    if (!operation.canStart) return blockIssue(proposal, "OPERATION_NOT_READY",
      operation.blockers[0]?.message ?? "Vérifiez les prérequis de cette phase avant le départ.");
    if (!evidence.upstream.length) return blockIssue(proposal, "SUBCONTRACT_PREDECESSOR_REQUIRED",
      "Aucune phase précédente ne justifie de pièces à envoyer. Vérifiez la gamme et la fourniture de matière.");
    if (proposal.validated_qty - proposal.issued_qty < 1) return blockIssue(proposal, "SUBCONTRACT_PREDECESSOR_QUANTITY",
      "Aucune pièce conforme supplémentaire n’est disponible à cette étape.");
    const pin = row.material_origin_id;
    const sources = path.treatments.size
      ? await treatmentSources(tx, row.of_id, evidence, path.treatments, pin)
      : materialIssueSources(evidence, path.stages, p.of_operation_id);
    if (path.treatments.size && !sources.length) return blockIssue(proposal, "SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED",
      "Aucune pièce du traitement précédent n’est libérée et transférée pour cet envoi. Vérifiez le contrôle et le transfert.");
    const m = evidence.material;
    if (!sources.length && !pin && !m.needs.length && !m.previousNeeds.length && !m.retainedNeeds.length &&
        !m.originPolicy.usedOrigins.length && !m.originPolicy.unresolvedOpeningOrigins?.length && !m.debits.length) {
      // WIP is identified by the actual previous phase, never by creating,
      // guessing or consuming a lot. Historical/opening or assembled stock
      // cannot silently become an untracked hand-off.
      const previous = proposal.predecessors[0];
      const phase = evidence.operations.find(op => op.id === previous?.id);
      const edge = evidence.dependencies.find(d => d.successor === p.of_operation_id && d.predecessor === previous?.id);
      if (evidence.upstream.length !== 1 || !phase || !["RUNNING", "DONE"].includes(phase.status)
        || !edge || edge.good < proposal.validated_qty || evidence.route.find(step => step.id === p.of_operation_id)?.conversion
        || usage.some(u => u.wip_predecessor_id !== phase.id))
        return blockIssue(proposal, "SUBCONTRACT_WIP_PREDECESSOR",
          "Vérifiez la phase précédente et ses pièces validées avant de confirmer l’envoi sans matière.");
      const otherLot = await tx.query(`SELECT 1 FROM public.stock_reservations r
        WHERE (r.of_id=$1::bigint OR (r.source_type='OF' AND r.source_id=$1::bigint::text))
          AND r.lot_id IS NOT NULL AND (r.qty_consumed>0 OR r.status='CONSUMED' OR
            (r.status='ACTIVE' AND r.qty_reserved>r.qty_consumed AND (r.expires_at IS NULL OR r.expires_at>now())))
        LIMIT 1`, [row.of_id]);
      if (otherLot.rows.length) return blockIssue(proposal, "SUBCONTRACT_ORIGIN_UNPROVEN",
        "Des lots sont engagés dans cet OF. Faites vérifier leur provenance pour cette phase.");
      const usable = Math.min(proposal.remaining_qty, proposal.validated_qty - proposal.issued_qty);
      return { ...proposal, source_kind: "WIP", available_qty: usable, suggested_qty: usable };
    }
    if (usage.some(u => u.wip_predecessor_id)) return blockIssue(proposal, "SUBCONTRACT_WIP_PREDECESSOR",
      "Des pièces sans lot ont déjà été envoyées pour cette phase. Vérifiez la provenance des pièces restantes.");
    // Never use lot availability as a piece count. The lot is a trace reference
    // only. Recheck ancestry and current quality of just the scoped candidates.
    const candidates = sources.filter(s => !pin || s.root === pin).map(s => s.lot);
    const lots = candidates.length ? (await tx.query<{ id: string; code: string; status: string }>(`
      WITH RECURSIVE ancestry(lot_id,ancestor) AS (
        SELECT id,id FROM public.lots WHERE id=ANY($1::uuid[])
        UNION SELECT a.lot_id,e.parent_lot_id FROM ancestry a
          JOIN public.stock_lot_genealogy_edges e ON e.child_lot_id=a.ancestor
         WHERE $2::uuid IS NOT NULL AND a.ancestor<>$2::uuid
      )
      SELECT l.id::text,l.lot_code AS code,l.lot_status::text AS status FROM public.lots l
       WHERE l.id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR EXISTS(
         SELECT 1 FROM ancestry a WHERE a.lot_id=l.id AND a.ancestor=$2::uuid))`, [candidates, pin])).rows : [];
    return completeIssueProposal(proposal, sources, usage, lots, evidence, path.stages, pin);
  } catch (error) {
    if (writing || !(error instanceof HttpError) || error.status >= 500) throw error;
    return blockIssue(proposal, error.code, error.message);
  }
}
