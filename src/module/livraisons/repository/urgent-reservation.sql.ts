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

// Physical evidence for a partial departure while the rest is still in production.
// Manual stock recovery reserves a batch in FREE. Only the ready-to-ship
// panel requires a physical transfer to DELIVERY before listing it.
export function physicalDeliveryReservation(deliveryLaneOnly: boolean) {
  return `(
  r.bon_livraison_ligne_id IS NULL AND r.qty_prepared = 0
  AND ${reservedStockOnHand(deliveryLaneOnly ? "delivery" : "partial")}
)`
}

// A reservation already on a BL still covers the order until actually consumed.
// Ordinary storage can hold an order even before it moves to the delivery lane.
export function reservedStockOnHand(scope: "delivery" | "partial" | "coverage") {
  const laneCondition = scope === "delivery" ? "lane.lane='DELIVERY'"
    : scope === "partial" ? "lane.lane IN ('DELIVERY','FREE')" : "(lane.location_id IS NULL OR lane.lane IN ('DELIVERY','FREE'))"
  return `(
  (r.expires_at IS NULL OR r.expires_at > now())
  AND EXISTS (
    SELECT 1 FROM public.emplacements slot
    ${scope === "coverage" ? "LEFT JOIN" : "JOIN"} public.stock_lane_locations lane ON lane.location_id=slot.location_id
    JOIN public.magasins store ON store.id=slot.magasin_id
    JOIN public.stock_levels level ON level.location_id=slot.location_id AND level.id=r.stock_level_id
    JOIN public.stock_batches batch ON batch.stock_level_id=level.id AND batch.id=r.stock_batch_id
    JOIN public.lots lot ON lot.id=batch.lot_id AND lot.article_id=level.article_id
    WHERE slot.location_id=r.location_id
      AND ${laneCondition}
      AND slot.is_active AND store.is_active AND slot.allow_outbound AND NOT slot.is_scrap
      AND slot.location_type='STORAGE' AND level.article_id=r.article_id AND batch.lot_id=r.lot_id
      AND lot.lot_status='LIBERE'
      AND (lot.expiry_at IS NULL OR lot.expiry_at >= (now() AT TIME ZONE 'Europe/Paris')::date)
      AND LEAST(batch.qty_total,batch.qty_reserved,level.qty_total,level.qty_reserved)
        >= r.qty_reserved-r.qty_consumed
  )
)`
}

export function partialDeliveryReservation(state: "af" | "source") {
  return `(
    (${state}.delivery_readiness_state = 'WAITING_STOCK' AND ${WITHDRAWN_URGENT_RESERVATION_SQL})
    OR (${state}.delivery_readiness_state IN ('WAITING_STOCK','PARTIALLY_AVAILABLE')
      AND ${physicalDeliveryReservation(false)})
  )`
}
