import type { PoolClient } from "pg";
import { SUBCONTRACT_QUARANTINE_STOCK } from "../../receptions/repository/receipt-subcontract-stock-evidence";

type Edge = { predecessor: string; successor: string };
type Transfer = { operation_id: string; successor_operation_id: string; subcontract_origin_id: string; effective: number };
type Scope = { nc_id: string; operation_id: string; origin_id: string; other_origin_ids?: string[] };

// A supplier NC remains open on the segregated lot. It can only be scoped
// away from operations reached by an effective release of the good pieces.
// This never makes a lot eligible or creates a transfer.
export function allowedAfterSorting(
  openIds: readonly string[], scopes: readonly Scope[], transfers: readonly Transfer[], dependencies: readonly Edge[],
): Set<string> {
  let allowed: Set<string> | undefined;
  for (const id of openIds) {
    const matches = scopes.filter(row => row.nc_id === id);
    if (matches.length !== 1) return new Set();
    const scope = matches[0];
    const reachable = new Set(transfers.filter(row => row.operation_id === scope.operation_id &&
      row.effective > 0 && (row.subcontract_origin_id === scope.origin_id ||
        scope.other_origin_ids?.includes(row.subcontract_origin_id)) &&
      dependencies.some(edge => edge.predecessor === row.operation_id && edge.successor === row.successor_operation_id))
      .map(row => row.successor_operation_id));
    // Set iteration visits newly discovered successors, even with a non-linear route.
    for (const operationId of reachable) {
      for (const edge of dependencies) {
        if (edge.predecessor === operationId && edge.successor !== scope.operation_id) reachable.add(edge.successor);
      }
    }
    if (!allowed) allowed = reachable;
    else for (const operationId of allowed) if (!reachable.has(operationId)) allowed.delete(operationId);
    if (!allowed.size) break;
  }
  return allowed ?? new Set();
}

export async function allowedAfterSortingTx(
  tx: Pick<PoolClient, "query">, ofId: number, openIds: string[], transfers: Transfer[], dependencies: Edge[],
) {
  if (!openIds.length || !transfers.some(transfer => transfer.effective > 0)) return new Set<string>();
  // Transfers are capped by the quantity actually released for each return.
  // A wholly rejected return cannot supply one, but another verified return
  // on this same package can. Do not waive any OF or operation hold.
  const { rows } = await tx.query<Scope>(`
    SELECT nc.id::text AS nc_id, nc.of_operation_id::text AS operation_id, origin.id::text AS origin_id,
           ARRAY(SELECT other.id::text FROM public.reception_subcontract_origins other
                 WHERE other.package_id=origin.package_id AND other.id<>origin.id
                   AND other.id=ANY($4::uuid[])) AS other_origin_ids
      FROM public.non_conformity nc
      JOIN public.reception_processing_events e ON e.receipt_line_id=nc.reception_ligne_id
        AND e.event_type=$3 AND e.details->>'nonConformityId'=nc.id::text
        AND e.details->>'lotId'=nc.lot_id::text AND e.details->>'disposition'='SUPPLIER_NC'
        AND e.details->>'destination'='QUARANTINE' AND e.details->>'unit'=nc.unite
        AND e.details->'quantityIsolated'=to_jsonb(nc.qty) AND e.details->'quantity'=to_jsonb(nc.qty)
      JOIN public.reception_fournisseur_lignes line ON line.id=e.receipt_line_id
        AND line.lot_id::text=e.details->>'sourceLotId' AND line.lot_id<>nc.lot_id
      JOIN public.reception_subcontract_origins origin ON origin.receipt_line_id=line.id
        AND origin.id::text=e.details->>'originId' AND origin.issue_event_id::text=e.details->>'sourceIssueId'
        AND origin.quantity>=nc.qty AND e.details->'quantityGood'=to_jsonb(origin.quantity-nc.qty)
      JOIN public.subcontract_work_packages p ON p.id=origin.package_id AND p.of_operation_id=nc.of_operation_id
      JOIN public.commande_fournisseur_ligne purchase ON purchase.id=p.supplier_order_line_id
      JOIN public.commande_fournisseur cf ON cf.id=purchase.commande_id AND cf.fournisseur_id=nc.fournisseur_id
      JOIN public.lots segregated ON segregated.id=nc.lot_id AND segregated.lot_status='QUARANTAINE'
      JOIN public.stock_movements m ON m.source_document_id::text=line.id::text
        AND m.id::text=e.details->>'movementId' AND m.status='POSTED'
        AND m.movement_type='IN' AND m.reason_code='SUBCONTRACT_QUARANTINE'
      JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.lot_id=nc.lot_id
        AND ml.qty=nc.qty AND ml.unite=nc.unite
      JOIN public.emplacements place ON place.id=ml.dst_emplacement_id
        AND place.location_type='QUARANTINE' AND place.location_id::text=e.details->>'quarantineLocationId'
      WHERE nc.of_id=$1 AND nc.id=ANY($2::uuid[]) AND nc.qty>0 AND nc.status::text NOT IN ('CLOSED','CANCELLED')
        AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversal
                         WHERE reversal.reversal_of_id=m.id AND reversal.status='POSTED')
        AND EXISTS (SELECT 1 FROM public.reception_processing_events verified
          WHERE verified.receipt_line_id=line.id AND verified.event_type='SUBCONTRACT_RETURN_VERIFIED'
            AND verified.details->>'nonConformityId'=nc.id::text AND verified.details->>'proofStatus' IN ('VERIFIED','NOT_APPLICABLE')
            AND verified.details->>'movementId'=m.id::text AND verified.details->>'verdict'='NON_CONFORME'
            AND verified.details->>'sourceIssueId'=origin.issue_event_id::text
            AND (verified.details->'goodAppearanceConfirmed'='true'::jsonb
              OR (origin.quantity=nc.qty AND verified.details->'goodAppearanceConfirmed'='false'::jsonb))
            AND verified.details->'quantityGood'=e.details->'quantityGood'
            AND verified.details->'quantityIsolated'=e.details->'quantityIsolated')
  `, [ofId, openIds, SUBCONTRACT_QUARANTINE_STOCK,
    transfers.filter(row => row.effective > 0).map(row => row.subcontract_origin_id)]);
  return allowedAfterSorting(openIds, rows, transfers, dependencies);
}

// A deliberate hold of the OF or of this phase always takes precedence.
// Read the most recent decision for each target independently.
export const EXPLICIT_OPERATION_HOLD = `EXISTS (
  SELECT 1 FROM (VALUES ('OF',o.id::text), ('OF_OPERATION',op.id::text)) target(kind, id)
  CROSS JOIN LATERAL (
    SELECT d.decision, d.verdict FROM public.quality_release_decision d
    WHERE d.object_type=target.kind AND d.object_id=target.id
    ORDER BY d.decided_at DESC,d.created_at DESC,d.id DESC LIMIT 1
  ) latest WHERE latest.decision IN ('HOLD','REJECT') OR latest.verdict='NON_CONFORME'
)`;
