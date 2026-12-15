import type { PoolClient } from "pg";
import { HttpError } from "../../utils/httpError";
import { readSubcontractPredecessorsTx } from "../commande-fournisseur/repository/subcontract-purchase.repository";
import { readExternalTransfers, readSubcontractFlows } from "./subcontract-flow.repository";

type Db = Pick<PoolClient, "query">;
type Route = ReadonlyMap<string, { kind: string | null }>;

/** Stop at the nearest treatment on each active branch. A historical transfer
 * from a previous cycle or to a different operation is not evidence here. */
async function treatmentInputs(tx: Db, operationId: string, route: Route) {
  const edges = new Map<string, Set<string>>();
  const queue = [operationId], seen = new Set(queue);
  for (const id of queue) {
    for (const p of await readSubcontractPredecessorsTx(tx, id)) {
      if (!route.has(p.id) || seen.size > 1000) {
        throw new HttpError(409, "SUBCONTRACT_ROUTE_INVALID", "Vérifiez les opérations précédant la reprise.");
      }
      if (route.get(p.id)?.kind === "SOUS_TRAITANCE") {
        const destinations = edges.get(p.id) ?? new Set<string>();
        destinations.add(id);
        edges.set(p.id, destinations);
      } else if (!seen.has(p.id)) {
        seen.add(p.id);
        queue.push(p.id);
      }
    }
  }
  return edges;
}

/** A checked TR lot and its original MP are distinct. Tie the new issue to
 * the effective transfer for the same OF, branch, lot and supplier line. */
export async function returnedLotForMachiningTx(
  tx: Db, input: { ofId: number; lotId: string; originLotId: string; quantity: number; operationId: string },
  route: Route, machining: string[],
): Promise<boolean> {
  if (input.lotId === input.originLotId || !machining.length) return false;
  const { rows } = await tx.query<{ id: string; origin: string | null }>(`
    SELECT origin.id::text, COALESCE(src.material_origin_id,issue.lot_id)::text AS origin
      FROM public.reception_fournisseur_lignes line
      JOIN public.reception_subcontract_origins origin ON origin.receipt_line_id=line.id
      JOIN public.subcontract_work_packages p ON p.id=origin.package_id
      JOIN public.subcontract_work_package_ledger issue ON issue.id=origin.issue_event_id
        AND issue.package_id=p.id AND issue.event_type='ISSUE'
      LEFT JOIN public.subcontract_purchase_origins src ON src.line_id=p.supplier_order_line_id
     WHERE line.lot_id=$1::uuid`, [input.lotId]);
  if (!rows.length) return false;
  const origins = new Set(rows.filter(r => r.origin === input.originLotId).map(r => r.id));
  const fail = () => new HttpError(409, "SUBCONTRACT_RETURN_LOT_NOT_TRANSFERRED",
    "Le lot de traitement ne couvre pas ce départ. Vérifiez le lot libéré et la quantité transférée à la reprise.");
  if (!origins.size) throw fail();
  const prior = await tx.query<{ issued: number }>(`
    SELECT COALESCE(sum(e.qty),0)::float8 AS issued
    FROM public.subcontract_work_package_ledger e
    JOIN public.subcontract_work_packages p ON p.id=e.package_id
    JOIN public.subcontract_purchase_origins src ON src.line_id=p.supplier_order_line_id
    WHERE p.of_operation_id=$1::uuid AND e.event_type='ISSUE' AND e.lot_id=$2::uuid
      AND src.material_origin_id=$3::uuid`, [input.operationId, input.lotId, input.originLotId]);
  // The pending ISSUE is already in the same transaction. On a failure it rolls back.
  const dispatched = Math.max(input.quantity, prior.rows[0]?.issued ?? 0);
  for (const operationId of machining) {
    const edges = await treatmentInputs(tx, operationId, route);
    const flows = (await readSubcontractFlows(tx, [...edges.keys()])).filter(f => f.ofId === input.ofId);
    const transfers = await readExternalTransfers(tx, flows);
    const usable = transfers.reduce((sum, transfer) =>
      origins.has(transfer.subcontract_origin_id) && edges.get(transfer.operation_id)?.has(transfer.successor_operation_id)
        ? sum + transfer.effective : sum, 0);
    if (usable + 1e-9 < dispatched) throw fail();
  }
  return true;
}
