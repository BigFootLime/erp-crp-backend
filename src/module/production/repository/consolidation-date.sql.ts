/** Customer commitments outrank a producer's planned end. Historic groups can
 * have no date at all. Derive a date at read time without rewriting their credits. */
export function consolidationDueDate(
  source: "o" | "s" | "source_order",
  stored?: "a" | "allocation",
): string {
  return `COALESCE((
    SELECT COALESCE((
      SELECT min(COALESCE(part.due_date, root.initial_due_date))
      FROM public.commande_ligne_affaire_allocation demand
      JOIN public.delivery_promise_roots root ON root.allocation_id = demand.id
      JOIN public.delivery_promise_parts part ON part.root_id = root.id AND part.retired_at IS NULL
      WHERE demand.commande_ligne_id = line.id AND customer_order.ar_sent_at IS NOT NULL
        AND ${source}.affaire_id IN (demand.livraison_affaire_id, demand.production_affaire_id)
        AND part.quantity > COALESCE((SELECT sum(sent.quantity) FROM public.delivery_promise_shipments sent
          WHERE sent.part_id = part.id), 0)
    ), line.delai_client, customer_order.date_livraison_prevue)::date
    FROM public.commande_ligne line
    JOIN public.commande_client customer_order ON customer_order.id = line.commande_id
    WHERE line.id = ${source}.commande_ligne_id AND customer_order.id = ${source}.commande_id
      AND line.article_id = ${source}.article_id AND ${source}.parent_of_id IS NULL
      AND customer_order.order_type <> 'INTERNE'
  ), ${stored ? stored + ".due_date, " : ""}${source}.date_fin_prevue::date)`;
}
