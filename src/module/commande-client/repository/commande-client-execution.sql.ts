/**
 * A consolidated source keeps its own customer, schedule target and delivery
 * share. Only the producer carries operations, output and quality evidence.
 * Follow the live allocation, never the source number or a historical group.
 * The outer query aliases the source OF as o.
 */
export const executionOwnerJoins = `
  LEFT JOIN public.production_consolidation_allocations share
    ON share.source_of_id=o.id AND share.state='ACTIVE' AND share.quantity>0
  LEFT JOIN public.production_consolidations bundle
    ON bundle.id=share.consolidation_id AND bundle.state='ACTIVE'
  LEFT JOIN public.ordres_fabrication producer
    ON producer.id=bundle.producer_of_id AND producer.statut<>'ANNULE'
   AND producer.piece_technique_id=o.piece_technique_id
   AND producer.article_id IS NOT DISTINCT FROM o.article_id`;

// $1 is the order id. Keep unrelated routes and all active child orders.
export const orderExecutionIds = `
  SELECT COALESCE(producer.id,o.id)
  FROM public.ordres_fabrication o
  LEFT JOIN public.commande_ligne l ON l.id=o.commande_ligne_id
  ${executionOwnerJoins}
  WHERE (o.commande_id=$1 OR l.commande_id=$1) AND o.statut<>'ANNULE'`;

/** Find every active commercial source for an execution OF, including an
 * existing producer that contributes its spare quantity to another order. */
export const executionSources = `
  SELECT producer.id AS producer_id, source.id AS source_id,
    COALESCE(source.commande_id,line.commande_id) AS order_id,
    share.quantity,share.received_quantity,
    COALESCE(promise.due, CASE WHEN client.order_type='INTERNE' THEN line.delai_interne END,
      line.delai_client,share.due_date) AS due
  FROM public.production_consolidations bundle
  JOIN public.ordres_fabrication producer ON producer.id=bundle.producer_of_id AND producer.statut<>'ANNULE'
  JOIN public.production_consolidation_allocations share
    ON share.consolidation_id=bundle.id AND share.state='ACTIVE' AND share.quantity>0
  JOIN public.ordres_fabrication source ON source.id=share.source_of_id AND source.statut<>'ANNULE'
    AND source.piece_technique_id=producer.piece_technique_id
    AND source.article_id IS NOT DISTINCT FROM producer.article_id
  LEFT JOIN public.commande_ligne line ON line.id=source.commande_ligne_id
  LEFT JOIN public.commande_client client ON client.id=COALESCE(source.commande_id,line.commande_id)
  LEFT JOIN LATERAL (
    SELECT min(part.due_date) AS due FROM public.delivery_promise_roots root
    JOIN public.delivery_promise_parts part ON part.root_id=root.id AND part.retired_at IS NULL
    WHERE root.line_id=source.commande_ligne_id AND part.quantity>COALESCE((
      SELECT sum(delivery.quantity) FROM public.delivery_promise_shipments delivery WHERE delivery.part_id=part.id),0)
  ) promise ON true
  WHERE bundle.state='ACTIVE'`;
