import { OF_FLOW_JOINS } from "../../production/repository/of-flow.sql"

// A recovery replaces borrowed stock. Its planning (even a pending request)
// must not freeze the donor's remaining physical reservations.
// Fully received orders may still have an administrative EN_COURS / EN_PAUSE status.
export function noOpenDeliveryProduction(command: "command" | "cc"): string {
  return `NOT EXISTS (
    SELECT 1 FROM public.ordres_fabrication o
    ${OF_FLOW_JOINS}
    WHERE o.commande_id = ${command}.id
      AND o.statut::text NOT IN ('ANNULE','TERMINE','CLOTURE')
      AND flow.flow_stage <> 'DONE'
      AND NOT EXISTS (
        SELECT 1 FROM public.delivery_urgency_recoveries recovery
        WHERE recovery.recovery_of_id IN (o.id, o.root_of_id)
      )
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
