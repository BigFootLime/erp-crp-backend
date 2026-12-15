import { issuedInvoice } from "./affair-invoice-shares.sql";

// date_expedition and date_livraison are observations, not contractual dates.
// A shipped note can await proof of delivery without being late.
export const deliveryProgressJoin = `
      LEFT JOIN LATERAL (
        SELECT MIN(promise.due) AS due,
          BOOL_OR(CASE
            WHEN bl.statut='DELIVERED' THEN FALSE
            WHEN bl.statut='SHIPPED' THEN COALESCE(bl.date_expedition,
              (bl.shipped_at AT TIME ZONE 'Europe/Paris')::date) > promise.due
            ELSE (now() AT TIME ZONE 'Europe/Paris')::date > promise.due
          END) AS is_late,
          BOOL_OR(bl.statut IN ('SHIPPED','DELIVERED') AND line.quantite>COALESCE((
            SELECT SUM(src.quantity_consumed)
            FROM public.facture_source_allocations src
            JOIN public.facture f ON f.id=src.facture_id AND f.client_id=bl.client_id
            WHERE src.source_type='DELIVERY_LINE' AND src.source_line_id=line.id::text
              AND src.source_id=bl.id::text AND src.allocation_status='CONSUMED' AND ${issuedInvoice}
          ),0)) AS has_unbilled
        FROM public.bon_livraison_ligne line
        LEFT JOIN public.commande_ligne cl ON cl.id=line.commande_ligne_id
        LEFT JOIN LATERAL (
          SELECT COALESCE(CASE WHEN bl.statut IN ('SHIPPED','DELIVERED') THEN (
            SELECT MIN(COALESCE(s.departure_due_date_at_shipment,s.due_date_at_shipment))
            FROM public.bon_livraison_ligne_allocations x
            JOIN public.delivery_promise_shipments s ON s.bl_allocation_id=x.id
            WHERE x.bon_livraison_ligne_id=line.id
          ) ELSE (
            SELECT MIN(p.due_date) FROM public.delivery_promise_roots r
            JOIN public.delivery_promise_parts p ON p.root_id=r.id AND p.retired_at IS NULL
            WHERE r.affaire_id=bl.affaire_id AND r.line_id=line.commande_ligne_id
              AND p.quantity > COALESCE((SELECT SUM(s.quantity) FROM public.delivery_promise_shipments s WHERE s.part_id=p.id),0)
          ) END, cl.delai_client,
            CASE WHEN trim(line.delai_client) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
              AND pg_input_is_valid(trim(line.delai_client),'date')
            THEN trim(line.delai_client)::date END) AS due
        ) promise ON TRUE
        WHERE line.bon_livraison_id=bl.id
      ) progress ON TRUE
`;
