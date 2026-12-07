// A recovery replaces borrowed stock. Its planning (even a pending request)
// must not freeze the donor's remaining physical reservations.
export function noOpenDeliveryProduction(command: "command" | "cc"): string {
  return `NOT EXISTS (
    SELECT 1 FROM public.ordres_fabrication production
    WHERE production.commande_id = ${command}.id
      AND production.statut::text NOT IN ('ANNULE','TERMINE','CLOTURE')
      AND NOT EXISTS (
        SELECT 1 FROM public.delivery_urgency_recoveries recovery
        WHERE recovery.recovery_of_id IN (production.id, production.root_of_id)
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
