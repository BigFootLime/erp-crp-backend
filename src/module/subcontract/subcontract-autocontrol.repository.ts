import { returnedLotForMachiningTx } from "./subcontract-machining-lot.repository";
import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import { SUBCONTRACT_ISSUE_SCOPE } from "./subcontract-issue-scope";
import { qualitySha256 } from "../qualite/domain/quality-policy";
import { readSubcontractPredecessorsTx } from "../commande-fournisseur/repository/subcontract-purchase.repository";
import {
  hasFrozenMachiningAutocontrolPlan, readMachiningAutocontrolLots, recordSubcontractIssueAutocontrol, type QualityActor,
} from "../qualite/repository/quality-360.repository";
import { confirmPaperSubcontractIssue, listWorkshopPaperScans, PAPER_SUBCONTRACT_ISSUE_COMMAND } from "./subcontract-paper-proof.repository";
import type { PaperDepartureAttestation } from "./subcontract-input.validators";

type Db = Pick<PoolClient, "query">;

async function getMachiningProofRoute(tx: Db, ofId: number, operationId: string) {
  const routes = (await tx.query<{ id: string; phase: number; label: string; kind: string | null }>(
    "SELECT op.id::text,op.phase::int,op.designation AS label,COALESCE((SELECT f->>'type_operation' " +
    "FROM jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) f WHERE f->>'phase'=op.phase::text LIMIT 1),s.type_operation) AS kind " +
    "FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id " +
    "LEFT JOIN public.pieces_techniques_operations s ON s.id=op.source_piece_operation_id " +
    "WHERE op.of_id=$1 AND op.status::text<>'CANCELLED' " +
    "AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))",
    [ofId],
  )).rows;
  const byId = new Map(routes.map(route => [route.id, route]));
  const seen = new Set<string>();
  const planned: Array<typeof routes[number]> = [];
  const paper: Array<typeof routes[number]> = [];
  const frontier = [operationId];
  for (let i = 0; i < frontier.length; i++) {
    const id = frontier[i];
    if (seen.has(id)) continue;
    seen.add(id);
    const current = byId.get(id);
    if (seen.size > 1000 || !current) {
      throw new HttpError(409, "SUBCONTRACT_ROUTE_INVALID", "Vérifiez la chaîne des opérations de l’OF avant le départ.");
    }
    if (["FRAISAGE", "TOURNAGE", "REPRISE"].includes(current.kind ?? "")) {
      const target = await hasFrozenMachiningAutocontrolPlan(tx, ofId, id) ? planned : paper;
      target.push(current);
    } else if (id === operationId || current.kind !== "SOUS_TRAITANCE") {
      const predecessors = await readSubcontractPredecessorsTx(tx, id);
      frontier.push(...predecessors.map(operation => operation.id));
    }
  }
  const routeKnown = byId.get(operationId)?.kind === "SOUS_TRAITANCE"
    && [...seen].every(id => Boolean(byId.get(id)?.kind?.trim()));
  return { planned, paper, routeKnown, byId };
}

export async function getPaperSubcontractAttestationOptions(tx: Db, operationId: string) {
  const { of_id } = (await tx.query<{ of_id: number }>(
    "SELECT of_id::int FROM public.of_operations WHERE id=$1::uuid", [operationId],
  )).rows[0] ?? {};
  if (!of_id) return undefined;
  const { paper } = await getMachiningProofRoute(tx, of_id, operationId);
  if (!paper.length) return undefined;
  return {
    of_id,
    operations: paper.map(({ id, phase, label }) => ({ id, phase, label })),
    documents: await listWorkshopPaperScans(tx, of_id),
  };
}

export function hashPaperSubcontractAttestations(attestations: readonly PaperDepartureAttestation[]) {
  return attestations.length ? qualitySha256([...attestations].sort((a, b) => a.operation_id.localeCompare(b.operation_id))) : null;
}

export async function readPaperSubcontractIssueHash(tx: Db, issueId: string) {
  return (await tx.query<{ request_hash: string }>(
    "SELECT request_hash FROM public.consumable_commands WHERE idempotency_key=$1::uuid AND command_type=$2",
    [issueId, PAPER_SUBCONTRACT_ISSUE_COMMAND],
  )).rows[0]?.request_hash ?? null;
}

export async function bindSubcontractIssueAutocontrol(
  tx: PoolClient,
  input: {
    ofId: number; operationId: string; issueId: string; lotId: string | null; wipPredecessorId?: string | null;
    materialOriginId: string | null; quantity: number; unit: string;
    paperAttestations?: PaperDepartureAttestation[];
  },
  actor: QualityActor,
) {
  const { planned, paper, routeKnown, byId } = await getMachiningProofRoute(tx, input.ofId, input.operationId);
  const wip = input.lotId === null;
  if (wip && (!input.wipPredecessorId || !routeKnown || !byId.has(input.wipPredecessorId) || input.materialOriginId))
    throw new HttpError(409, "SUBCONTRACT_WIP_PREDECESSOR", "Vérifiez le lien de la phase précédente avant le départ de l’encours.");
  const attestations = input.paperAttestations ?? [];
  const proofHash = hashPaperSubcontractAttestations(attestations);
  if (!paper.length && proofHash) {
    throw new HttpError(422, "SUBCONTRACT_PAPER_SCOPE", "Utilisez la fiche d’autocontrôle de l’opération dotée d’un plan figé.");
  }
  // Keep pinned evidence from clients that still send an attestation. Otherwise
  // record the frozen-plan requirements so a later route change cannot alter the return.
  if (!proofHash && (planned.length || routeKnown)) {
    const scope = {
      lotId: input.lotId, operationId: input.operationId, quantity: input.quantity, unit: input.unit,
      ...(wip ? { wipPredecessorId: input.wipPredecessorId } : {}),
      proofScope: planned.length ? "REQUIRED" : "NOT_APPLICABLE",
      machiningOperationIds: planned.map(op => op.id),
    };
    await tx.query(`INSERT INTO public.consumable_commands(idempotency_key,actor_id,of_id,command_type,request_hash,response)
      SELECT i.id,$2,$3,$4,$5,$6::jsonb FROM public.subcontract_work_package_ledger i
      JOIN public.subcontract_work_packages p ON p.id=i.package_id
      JOIN public.commande_fournisseur_ligne cl ON cl.id=p.supplier_order_line_id
      WHERE i.id=$1::uuid AND i.event_type='ISSUE' AND p.of_operation_id=$7::uuid
        AND i.lot_id IS NOT DISTINCT FROM $8::uuid AND i.wip_predecessor_id IS NOT DISTINCT FROM $9::uuid
        AND EXISTS(SELECT 1 FROM public.articles_traitement t WHERE t.article_id=cl.article_id)`,
    [input.issueId, actor.user_id, input.ofId, SUBCONTRACT_ISSUE_SCOPE, qualitySha256(scope),
      JSON.stringify(scope), input.operationId, input.lotId, input.wipPredecessorId ?? null]);
  }
  if (!planned.length && !paper.length) return [];

  const lots = await readMachiningAutocontrolLots(tx, input.ofId);
  if (input.lotId === null) {
    if (lots.length) throw new HttpError(409, "SUBCONTRACT_AUTOCONTROL_LOT_UNVERIFIED",
      "Des lots sont associés à cet OF. Faites vérifier leur traçabilité avant le départ.");
    await recordSubcontractIssueAutocontrol(tx, {
      ...input, originLotId: null, checkedReturnLot: false, unambiguousOfOrigin: true,
      machiningPredecessors: planned.map(op => op.id),
    }, actor);
    return proofHash ? confirmPaperSubcontractIssue(tx, {
      ...input, actorId: actor.user_id, originLotId: null, proofHash, required: paper.map(op => op.id), attestations,
    }) : [];
  }
  const matching = (await tx.query<{ id: string }>(
    "WITH RECURSIVE ancestry(id) AS (SELECT $1::uuid UNION SELECT e.parent_lot_id " +
    "FROM ancestry a JOIN public.stock_lot_genealogy_edges e ON e.child_lot_id=a.id) " +
    "SELECT id::text FROM ancestry WHERE id=ANY($2::uuid[])",
    [input.lotId, lots.map(lot => lot.id)],
  )).rows.map(row => row.id);
  const requestedOrigin = input.materialOriginId ?? (matching.includes(input.lotId) ? input.lotId : null);
  const originLotId = requestedOrigin
    ? matching.find(id => id === requestedOrigin)
    : matching.length === 1 ? matching[0] : undefined;
  if (!originLotId) throw new HttpError(409, "SUBCONTRACT_AUTOCONTROL_LOT_UNVERIFIED",
    "L’origine de ce lot doit être reliée sans ambiguïté à l’OF avant le départ.");
  const machiningPredecessors = planned.map(op => op.id);
  const checkedReturnLot = await returnedLotForMachiningTx(tx, { ...input, lotId: input.lotId, originLotId }, byId, machiningPredecessors);
  await recordSubcontractIssueAutocontrol(tx, {
    ...input, originLotId, checkedReturnLot, unambiguousOfOrigin: lots.length === 1 && !checkedReturnLot, machiningPredecessors,
  }, actor);
  return proofHash ? confirmPaperSubcontractIssue(tx, {
    ...input, actorId: actor.user_id, originLotId, proofHash, required: paper.map(op => op.id), attestations,
  }) : [];
}
