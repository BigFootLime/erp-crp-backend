import { executionOwnerJoins } from "../../commande-client/repository/commande-client-execution.sql"
import { OF_FLOW_JOINS } from "../../production/repository/of-flow.sql"

// Keep the source line for the delivery; derive progress from the OF that
// physically ran the operations. Inactive allocations are never a shortcut.
const deliveryExecutions = (command: "command" | "cc") => `(
    SELECT o.commande_ligne_id AS source_line_id, o.id AS source_of_id, o.root_of_id AS source_root,
      COALESCE(producer.id,o.id) AS execution_id
    FROM public.ordres_fabrication o
    ${executionOwnerJoins}
    WHERE o.commande_id=${command}.id AND o.statut::text<>'ANNULE'
  ) origin JOIN public.ordres_fabrication o ON o.id=origin.execution_id`

// A recovery replaces borrowed stock. Its planning (even a pending request)
// must not freeze the donor's remaining physical reservations.
// Fully received orders may still have an administrative EN_COURS / EN_PAUSE status.
export function noOpenDeliveryProduction(command: "command" | "cc"): string {
  return `NOT EXISTS (
    SELECT 1 FROM ${deliveryExecutions(command)}
    ${OF_FLOW_JOINS}
    WHERE o.statut::text NOT IN ('ANNULE','TERMINE','CLOTURE')
      AND flow.flow_stage <> 'DONE'
      AND NOT EXISTS (
        SELECT 1 FROM public.delivery_urgency_recoveries recovery
        WHERE recovery.recovery_of_id IN (o.id, o.root_of_id, origin.source_of_id, origin.source_root)
      )
  )`
}

// Launch-time technical holds can outlive the dossier. Require evidence for
// this line and every non-cancelled OF before allowing preparation.
export function completedDeliveryLine(command: "command" | "cc"): string {
  const allocation = command === "command" ? "allocation" : "a"
  return `EXISTS (
    SELECT 1 FROM ${deliveryExecutions(command)}
    ${OF_FLOW_JOINS}
    WHERE o.statut::text <> 'ANNULE'
    HAVING bool_or(origin.source_line_id = ${allocation}.commande_ligne_id)
       AND bool_and(flow.flow_stage = 'DONE' AND o.technical_readiness IS NOT DISTINCT FROM 'VALIDATED')
  )`
}

// Both the affairs list and the cart use r for the physical reservation.
// An open production order must not hide a piece actually transferred to this allocation.
export const WITHDRAWN_URGENT_RESERVATION_SQL = `EXISTS (
  SELECT 1 FROM public.delivery_urgency_transfers transfer
  JOIN public.delivery_urgency_requests request ON request.withdrawn_id = transfer.withdrawal_id
  WHERE request.status = 'WITHDRAWN'
    AND request.beneficiary_allocation_id = r.commande_ligne_affaire_allocation_id
    AND transfer.beneficiary_reservation_id = r.id
    AND transfer.quantity >= r.qty_reserved
)`
