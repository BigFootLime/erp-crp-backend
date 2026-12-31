/**
 * Same physical balance as Affaires à livrer. Keep reservations and BLs
 * still being prepared in the outstanding quantity. Sum each shipment once
 * before joining the independently split and revised promise schedule.
 * Incomplete allocations are not evidence of a zero balance.
 */
export const COMMANDE_DELIVERY_PROGRESS_SQL = `
  LEFT JOIN LATERAL (
    WITH balances AS (
      SELECT line.id, NULLIF(btrim(line.unite), '') AS unit, line.quantite AS ordered,
        allocation.qty_ordered AS allocated,
        allocation.qty_ordered - sent.quantity AS outstanding,
        CASE WHEN promise.quantity = allocation.qty_ordered - sent.quantity
          THEN promise.next_due END AS next_due,
        (affair.statut::text NOT IN ('ANNULE', 'ANNULEE', 'CANCELLED')
          AND NULLIF(btrim(line.unite), '') IS NOT NULL
          AND allocation.qty_ordered > 0 AND sent.quantity BETWEEN 0 AND allocation.qty_ordered
          AND sent.consistent) IS TRUE AS valid
      FROM public.commande_ligne line
      LEFT JOIN public.commande_ligne_affaire_allocation allocation
        ON allocation.commande_id = line.commande_id AND allocation.commande_ligne_id = line.id
      LEFT JOIN public.affaire affair ON affair.id = allocation.livraison_affaire_id
      LEFT JOIN LATERAL (
        SELECT COALESCE(sum(item.quantite), 0) AS quantity,
          COALESCE(bool_and(bl.client_id IS NOT DISTINCT FROM page.client_id), true) AS consistent
        FROM public.bon_livraison_ligne_allocations item
        JOIN public.bon_livraison_ligne bl_line ON bl_line.id = item.bon_livraison_ligne_id
        JOIN public.bon_livraison bl ON bl.id = bl_line.bon_livraison_id
        WHERE item.commande_ligne_affaire_allocation_id = allocation.id
          AND bl.statut IN ('SHIPPED','DELIVERED')
      ) sent ON true
      LEFT JOIN LATERAL (
        SELECT sum(part.quantity - shipped.quantity) AS quantity,
          min(part.due_date) FILTER (WHERE part.quantity > shipped.quantity) AS next_due
        FROM public.delivery_promise_roots root
        JOIN public.delivery_promise_parts part ON part.root_id = root.id AND part.retired_at IS NULL
        CROSS JOIN LATERAL (
          SELECT COALESCE(sum(shipment.quantity), 0) AS quantity
          FROM public.delivery_promise_shipments shipment WHERE shipment.part_id = part.id
        ) shipped
        WHERE root.allocation_id = allocation.id AND root.line_id = line.id
          AND root.commande_id = line.commande_id AND root.initial_quantity = allocation.qty_ordered
        HAVING bool_and(shipped.quantity <= part.quantity)
      ) promise ON true
      WHERE line.commande_id = page.id::bigint AND page.order_type <> 'INTERNE'
        AND page.statut NOT IN ('ANNULE', 'ARCHIVE')
    ), checked_lines AS (
      SELECT id, unit, sum(outstanding) AS remaining, min(next_due) AS next_due,
        bool_and(outstanding = 0 OR next_due IS NOT NULL) AS dated,
        bool_and(valid) AND sum(allocated) = ordered AND ordered > 0 AS valid
      FROM balances GROUP BY id, unit, ordered
    ), per_unit AS (
      SELECT unit, sum(remaining) AS remaining, min(next_due) AS next_due,
        bool_and(dated) AS dated, bool_and(valid IS TRUE) AS valid
      FROM checked_lines GROUP BY unit
    )
    SELECT CASE WHEN bool_and(valid) THEN jsonb_build_object(
      'next_due_date', CASE WHEN bool_and(dated) THEN min(next_due)::text END,
      'remaining', jsonb_agg(jsonb_build_object('unit', unit, 'quantity', trim_scale(remaining)::text) ORDER BY unit)
    ) END AS delivery_progress
    FROM per_unit
  ) delivery_balance ON true
`;
