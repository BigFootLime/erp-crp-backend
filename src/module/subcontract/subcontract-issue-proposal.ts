import { HttpError } from "../../utils/httpError";
import { physicalOutputForInput } from "../production/domain/physical-operation-quantities";
import type { OperationInputEvidence } from "../production/repository/operation-readiness.repository";

export type IssueEvidence = Parameters<OperationInputEvidence["observe"]>[0];
export type IssuePhase = { id: string; phase: number; label: string };
export type IssueOrigin = {
  lot_id: string; lot_code: string; kind: "MATERIAL" | "TREATMENT";
  available_qty: number; phase: number; label: string;
};
type IssueBlocker = { code: string; message: string; control_operation?: IssuePhase };
export type IssueProposal = {
  of_id: number; of_number: string; operation_id: string; phase: number; label: string;
  predecessors: IssuePhase[]; validated_qty: number; issued_qty: number; remaining_qty: number;
  available_qty: number; suggested_qty: number; unit: string; origins: IssueOrigin[];
  source_kind?: "MATERIAL" | "TREATMENT" | "WIP";
  flat_fee_max_qty?: number;
  blocker: IssueBlocker | null;
};
export type IssueUsage = {
  lot_id: string | null; material_origin_id: string | null; qty: number; package_qty: number;
  wip_predecessor_id?: string | null;
};
export type IssueSource = {
  lot: string; kind: IssueOrigin["kind"]; operation: string; quantity: number; root: string | null;
};

export function blockIssue(proposal: IssueProposal, code: string, message: string): IssueProposal {
  return { ...proposal, available_qty: 0, suggested_qty: 0, origins: [], blocker: { code, message } };
}

// Use the active physical route, never an unscoped inventory lookup or a
// numerical phase comparison. Stop at the last treatment on each branch.
export function issuePath(input: IssueEvidence, target: string) {
  const active = new Map(input.route.map(step => [step.id, step]));
  const parents = new Map<string, Set<string>>();
  for (const edge of input.dependencies) {
    const ids = parents.get(edge.successor) ?? new Set<string>();
    ids.add(edge.predecessor);
    parents.set(edge.successor, ids);
  }
  const stages = new Set<string>();
  const treatments = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  function visit(id: string): boolean {
    if (!active.has(id) || visiting.has(id) || stages.size > 1000) return false;
    if (stages.has(id)) return true;
    visiting.add(id);
    stages.add(id);
    for (const parent of parents.get(id) ?? []) {
      if (visiting.has(parent)) return false;
      if (active.get(parent)?.kind === "SOUS_TRAITANCE") {
        const destinations = treatments.get(parent) ?? new Set<string>();
        destinations.add(id);
        treatments.set(parent, destinations);
      } else if (!visit(parent)) return false;
    }
    visiting.delete(id);
    return true;
  }
  return active.get(target)?.kind === "SOUS_TRAITANCE" && visit(target) ? { stages, treatments } : null;
}

type Debit = {
  operationId: string; correctedBy: string | null; compensatesId: string | null;
  good: number; sources: Array<{ lotId: string; yieldGood?: number | null }>;
};

// A reservation, a quantity in mm and a released lot elsewhere in the plant
// are not evidence of good pieces. Corrections invalidate both debit rows.
export function materialIssueSources(input: IssueEvidence, stages: Set<string>, target: string): IssueSource[] {
  const policy = input.material.originPolicy;
  const byLot = new Map<string, IssueSource>();
  if (policy.unresolvedOpeningOrigins?.length) return [];
  for (const debit of input.material.debits as Debit[]) {
    if (debit.compensatesId || debit.correctedBy || !stages.has(debit.operationId)
      || debit.operationId === target || !(debit.good > 0)) continue;
    const single = new Set(debit.sources.map(s => s.lotId)).size === 1;
    const lots = single ? [{ lotId: debit.sources[0].lotId, yieldGood: debit.good }] : debit.sources;
    for (const source of lots) {
      const roots = policy.originsByLot[source.lotId];
      const good = Number(source.yieldGood);
      if (roots?.length !== 1 || !policy.usedOrigins.includes(roots[0]) ||
          !Number.isSafeInteger(good) || good <= 0) continue;
      const previous = byLot.get(source.lotId);
      if (previous && previous.operation !== debit.operationId) return [];
      byLot.set(source.lotId, { lot: source.lotId, kind: "MATERIAL", operation: debit.operationId,
        root: roots[0], quantity: (previous?.quantity ?? 0) + good });
    }
  }
  return [...byLot.values()];
}

/** Convert the proven input once at each unambiguous routing edge. Multiple
 * alternative inputs are never pooled to invent an extra complete unit. */
export function issueSourceCapacity(input: IssueEvidence, source: IssueSource, target: string, stages: Set<string>) {
  let qty = source.quantity;
  let id = source.operation;
  const seen = new Set<string>();
  while (id !== target) {
    if (seen.has(id)) return 0;
    seen.add(id);
    const next = new Set(input.dependencies.filter(d => d.predecessor === id && stages.has(d.successor)).map(d => d.successor));
    if (next.size !== 1) return 0;
    const stage = input.route.find(s => next.has(s.id));
    if (!stage) return 0;
    qty = physicalOutputForInput(qty, stage.conversion);
    id = stage.id;
  }
  return Number.isSafeInteger(qty) ? qty : 0;
}

export function completeIssueProposal(
  proposal: IssueProposal, sources: IssueSource[], usage: IssueUsage[],
  lots: { id: string; code: string; status: string }[], evidence: IssueEvidence,
  stages: Set<string>, pinnedRoot: string | null,
): IssueProposal {
  const remaining = Math.min(proposal.remaining_qty, proposal.validated_qty - proposal.issued_qty);
  const origins: IssueOrigin[] = [];
  let quarantined = false;
  for (const source of sources) {
    if (pinnedRoot && source.root !== pinnedRoot) continue;
    const lot = lots.find(item => item.id === source.lot);
    const step = evidence.operations.find(op => op.id === source.operation);
    if (!lot || !step) continue;
    const used = usage.filter(row => row.lot_id === lot.id &&
      (!pinnedRoot || !row.material_origin_id || row.material_origin_id === pinnedRoot))
      .reduce((sum, row) => sum + row.qty, 0);
    const available = Math.min(remaining, issueSourceCapacity(evidence, source, proposal.operation_id, stages) - used);
    if (available < 1) continue;
    if (lot.status !== "LIBERE") { quarantined = true; continue; }
    origins.push({ lot_id: lot.id, lot_code: lot.code, kind: source.kind, available_qty: available,
      phase: step.phase, label: step.label });
  }
  if (!origins.length) {
    if (quarantined) return blockIssue(proposal, "SUBCONTRACT_QUALITY_BLOCK", "L’origine de cet encours n’est plus libérée par la qualité.");
    if (sources.some(s => s.kind === "TREATMENT")) return blockIssue(proposal, "SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED",
      "Aucune pièce libérée et transférée de ce traitement ne reste disponible pour cet envoi.");
    return blockIssue(proposal, "SUBCONTRACT_ORIGIN_UNPROVEN",
      "Aucune origine matière consommée et disponible ne correspond à cet OF et à cette ligne fournisseur. Vérifiez le débit de matière.");
  }
  origins.sort((a, b) => a.phase - b.phase || a.lot_code.localeCompare(b.lot_code) || a.lot_id.localeCompare(b.lot_id));
  const available = Math.min(remaining, origins.reduce((sum, origin) => sum + origin.available_qty, 0));
  return { ...proposal, origins, source_kind: origins[0].kind, available_qty: available, suggested_qty: origins.length === 1 ? available : 0 };
}

export function resolveIssueOrigin(p: IssueProposal, requested: string | undefined, quantity: number) {
  if (p.blocker) throw new HttpError(409, p.blocker.code, p.blocker.message);
  if (p.source_kind === "WIP") {
    if (requested || p.predecessors.length !== 1 || p.origins.length) throw new HttpError(409,
      "SUBCONTRACT_WRONG_MATERIAL_ORIGIN", "Ce départ utilise uniquement les pièces validées de la phase précédente, sans lot matière.");
    if (quantity > p.remaining_qty) throw new HttpError(409, "SUBCONTRACT_OVER_ISSUE", "La sortie dépasse la quantité prévue du dossier.");
    if (quantity > p.available_qty) throw new HttpError(409, "SUBCONTRACT_PREDECESSOR_QUANTITY", "La quantité dépasse les pièces validées restant à envoyer.");
    return null;
  }
  if (!requested && p.origins.length !== 1) throw new HttpError(409, "SUBCONTRACT_ORIGIN_REQUIRED",
    "Plusieurs provenances sont disponibles. Choisissez celle de cet envoi.");
  const origin = requested ? p.origins.find(o => o.lot_id === requested) : p.origins[0];
  if (!origin) throw new HttpError(409, "SUBCONTRACT_WRONG_MATERIAL_ORIGIN",
    "Cette provenance ne correspond pas à l’encours disponible pour la phase de cet OF et cette ligne fournisseur.");
  if (quantity > p.remaining_qty) throw new HttpError(409, "SUBCONTRACT_OVER_ISSUE", "La sortie dépasse la quantité prévue du dossier.");
  if (quantity > p.available_qty || quantity > origin.available_qty) throw new HttpError(409,
    "SUBCONTRACT_PREDECESSOR_QUANTITY", "La quantité dépasse les pièces encore disponibles pour cette provenance à cette étape.");
  return origin.lot_id;
}
