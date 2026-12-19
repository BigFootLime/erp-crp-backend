import { resolvePlanningClientColor } from "../../planning/domain/planning-client-color";
import pool from "../../../config/database";
import type { ClientPortalIdentity } from "../types/client-portal.types";
import type { PortalPieceTrackingQuery } from "../validators/client-portal.validators";

export async function repoTrackPortalPieces(identity: ClientPortalIdentity, query: PortalPieceTrackingQuery) {
  const { page, pageSize, q } = query;
  // Some databases have no order-line position or update timestamp. Number the
  // authorized lines before applying search and pagination so their labels hold.
  const result = await pool.query(
    `WITH scoped AS MATERIALIZED (
       SELECT line.id, cc.id AS order_id, cc.numero AS order_number,
              NULLIF(btrim(cc.code_client), '') AS customer_order,
              COALESCE((to_jsonb(line)->>'ordre')::int,
                       row_number() OVER (PARTITION BY cc.id ORDER BY line.id)::int) AS line_number,
              line.code_piece AS part_number, cc.date_commande::date::text AS order_date,
              NULLIF(btrim(rev.plan_reference),'') AS plan_reference,
              line.designation, line.unite AS unit, line.quantite AS ordered,
              line.delai_client::text AS requested_date, cc.destinataire_id,
              published.statut AS order_status,
              GREATEST(cc.updated_at, (to_jsonb(line)->>'updated_at')::timestamptz) AS updated_at
         FROM public.client_portal_orders_v published
         JOIN public.commande_client cc ON cc.id=published.id::bigint AND cc.client_id=published.client_id
         JOIN public.client_portal_delivery_site_bindings binding
           ON binding.account_id=$1::uuid AND binding.delivery_address_id=cc.destinataire_id
         JOIN public.commande_ligne line ON line.commande_id=cc.id
         LEFT JOIN public.piece_technique_versions rev ON rev.id=line.piece_technique_version_id
        WHERE published.client_id=$2 AND cc.order_type='FERME'
     ), filtered AS (
       SELECT * FROM scoped
        WHERE $3='' OR strpos(lower(part_number),lower($3))>0
           OR strpos(lower(plan_reference),lower($3))>0
           OR strpos(lower(designation),lower($3))>0
           OR strpos(lower(order_number),lower($3))>0
           OR strpos(lower(customer_order),lower($3))>0
     ), current_page AS (
       SELECT * FROM filtered ORDER BY updated_at DESC, id DESC LIMIT $4 OFFSET $5
     ), tracking AS (
       SELECT line.id::text, line.updated_at, line.order_number, line.customer_order, line.line_number,
              line.part_number, line.designation, line.unit, line.order_date, line.plan_reference,
              CASE WHEN line.order_status NOT IN ('ANNULE','ANNULEE') AND sent.quantity<line.ordered
                   THEN COALESCE(factory.periods,'[]'::jsonb) ELSE '[]'::jsonb END AS workshop_periods,
              COALESCE(ar.initial_dates,ARRAY[]::text[]) AS initial_dates,
              COALESCE(factory.started,false) OR sent.quantity>0 OR COALESCE(line.order_status IN ('ANNULE','ANNULEE'),false) AS locked,
              COALESCE(factory.started,false) AS started,
              CASE WHEN factory.running AND sent.quantity<line.ordered AND line.order_status NOT IN ('ANNULE','ANNULEE')
                   THEN factory.phase END AS active_phase,
              line.ordered::text AS ordered_quantity,
              sent.quantity::text AS shipped_quantity,
              GREATEST(line.ordered-sent.quantity,0)::text AS remaining_quantity,
              line.requested_date, COALESCE(ar.parts,'[]'::jsonb) AS commitments,
              COALESCE(sent.delivered>=line.ordered AND line.ordered>0,false) AS delivered,
              CASE WHEN line.order_status IN ('ANNULE','ANNULEE') THEN 'CANCELLED'
                   WHEN sent.quantity>=line.ordered THEN 'SHIPPED'
                   WHEN sent.quantity>0 THEN 'PARTIAL'
                   WHEN factory.running THEN 'IN_PRODUCTION'
                   WHEN factory.paused THEN 'PAUSED'
                   WHEN factory.planned THEN 'PLANNED'
                   WHEN factory.finished_quantity>=line.ordered-sent.quantity THEN 'PRODUCTION_FINISHED'
                   ELSE 'ORDERED' END AS stage,
              CASE WHEN line.order_status NOT IN ('ANNULE','ANNULEE')
                        AND sent.quantity<line.ordered
                        AND factory.covered_quantity>=line.ordered-sent.quantity
                   THEN factory.end_on::text END AS estimated_workshop_date
         FROM current_page line
         CROSS JOIN LATERAL (
           SELECT COALESCE(sum(delivered.quantity),0) AS quantity,
                  sum(delivered.quantity) FILTER (WHERE bl.statut='DELIVERED') AS delivered
             FROM (
               SELECT item.quantite AS quantity, item.bon_livraison_ligne_id
                 FROM public.commande_ligne_affaire_allocation allocation
                 JOIN public.bon_livraison_ligne_allocations item
                   ON item.commande_ligne_affaire_allocation_id=allocation.id
                WHERE allocation.commande_ligne_id=line.id AND allocation.commande_id=line.order_id
               UNION ALL
               SELECT bl_line.quantite, bl_line.id
                 FROM public.bon_livraison_ligne bl_line
                WHERE bl_line.commande_ligne_id=line.id
                  AND NOT EXISTS (SELECT 1 FROM public.bon_livraison_ligne_allocations item
                    WHERE item.bon_livraison_ligne_id=bl_line.id AND item.commande_ligne_affaire_allocation_id IS NOT NULL)
             ) delivered
             JOIN public.bon_livraison_ligne bl_line ON bl_line.id=delivered.bon_livraison_ligne_id
             JOIN public.bon_livraison bl ON bl.id=bl_line.bon_livraison_id
            WHERE bl.client_id=$2 AND bl.adresse_livraison_id=line.destinataire_id
              AND bl.statut IN ('SHIPPED','DELIVERED')
         ) sent
         CROSS JOIN LATERAL (
           SELECT jsonb_agg(DISTINCT jsonb_build_object(
                    'start', COALESCE(ofa.date_lancement_reelle,ofa.date_lancement_prevue)::date::text,
                    'end', ofa.date_fin_prevue::date::text
                  )) FILTER (WHERE ofa.statut::text IN ('PLANIFIE','EN_COURS')
                    AND COALESCE(ofa.date_lancement_reelle,ofa.date_lancement_prevue)::date<=ofa.date_fin_prevue::date
                    AND ofa.date_fin_prevue>=CURRENT_DATE) AS periods,
                  bool_or(ofa.statut::text IN ('EN_COURS','EN_PAUSE','TERMINE','CLOTURE')
                         OR ofa.date_lancement_reelle IS NOT NULL OR current_op.kind IS NOT NULL) AS started,
                  (array_agg(current_op.kind ORDER BY ofa.id) FILTER (WHERE current_op.kind IS NOT NULL))[1] AS phase,
                  bool_or(ofa.statut::text='EN_COURS') AS running,
                  bool_or(ofa.statut::text='EN_PAUSE') AS paused,
                  bool_or(ofa.statut::text='PLANIFIE') AS planned,
                  sum(ofa.quantite_bonne) FILTER (WHERE ofa.statut::text IN ('TERMINE','CLOTURE')) AS finished_quantity,
                  sum(ofa.quantite_lancee) FILTER (
                    WHERE ofa.statut::text IN ('PLANIFIE','EN_COURS')
                      AND ofa.date_fin_prevue>=CURRENT_DATE) AS covered_quantity,
                  max(ofa.date_fin_prevue) FILTER (
                    WHERE ofa.statut::text IN ('PLANIFIE','EN_COURS')
                      AND ofa.date_fin_prevue>=CURRENT_DATE) AS end_on
             FROM public.ordres_fabrication ofa
             LEFT JOIN LATERAL (
               SELECT CASE WHEN src.type_operation IN ('TOURNAGE','FRAISAGE','REPRISE') THEN 'MACHINING'
                           WHEN src.type_operation IN ('ASSEMBLAGE','MONTAGE') THEN 'ASSEMBLY'
                           WHEN src.type_operation='SOUS_TRAITANCE' THEN 'EXTERNAL'
                           WHEN src.type_operation='TRAITEMENT' THEN 'TREATMENT'
                           WHEN src.type_operation='CONTROLE' THEN 'CHECK'
                           WHEN src.type_operation='EMBALLAGE' THEN 'PACKING'
                           WHEN src.type_operation='DECOUPE' THEN 'CUTTING'
                           ELSE 'PRODUCTION' END AS kind
                 FROM public.of_operations op
                 LEFT JOIN public.pieces_techniques_operations src ON src.id=op.source_piece_operation_id
                WHERE op.of_id=ofa.id AND op.status='RUNNING' ORDER BY op.phase,op.id LIMIT 1
             ) current_op ON TRUE
            WHERE ofa.commande_id=line.order_id AND ofa.commande_ligne_id=line.id
              AND ofa.client_id=$2 AND ofa.parent_of_id IS NULL
              AND ofa.statut::text<>'ANNULE'
              AND NOT EXISTS (
                SELECT 1 FROM public.production_consolidation_allocations consolidated
                 WHERE consolidated.source_of_id=ofa.id AND consolidated.state='ACTIVE')
         ) factory
         CROSS JOIN LATERAL (
           SELECT array_agg(DISTINCT root.initial_due_date::text ORDER BY root.initial_due_date::text) AS initial_dates,
                  jsonb_agg(jsonb_build_object('date',part.due_date::text,
                      'quantity',(part.quantity-shipped.quantity)::text) ORDER BY part.due_date,part.id) FILTER (WHERE part.quantity>shipped.quantity) AS parts
             FROM public.delivery_promise_roots root
             JOIN public.delivery_promise_site_evidence evidence
               ON evidence.root_id=root.id AND evidence.delivery_address_id=line.destinataire_id
             LEFT JOIN public.delivery_promise_parts part ON part.root_id=root.id AND part.retired_at IS NULL
             CROSS JOIN LATERAL (
               SELECT COALESCE(sum(shipment.quantity),0) AS quantity
                 FROM public.delivery_promise_shipments shipment WHERE shipment.part_id=part.id
             ) shipped
            WHERE root.line_id=line.id AND root.commande_id=line.order_id
         ) ar
     )
     SELECT COALESCE((SELECT jsonb_agg(to_jsonb(tracking)-'updated_at' ORDER BY updated_at DESC,id::bigint DESC) FROM tracking),'[]'::jsonb) AS items,
            (SELECT count(*)::int FROM filtered) AS total, now()::text AS read_at,
            (SELECT jsonb_build_object('name', c.company_name, 'color',
                 CASE WHEN to_jsonb(c) ? 'planning_color_hex' THEN to_jsonb(c)->>'planning_color_hex'
                      ELSE COALESCE(to_jsonb(c)->>'color_hex', to_jsonb(c)->>'color') END)
               FROM public.clients c WHERE c.client_id=$2) AS palette`,
    [identity.accountId, identity.clientId, q, pageSize, (page-1)*pageSize],
  );
  const { items, total, read_at, palette } = result.rows[0];
  return {
    data: items,
    pagination: { page, pageSize, total },
    meta: { client_color: resolvePlanningClientColor(identity.clientId, palette?.name, palette?.color), source: "CERP", freshness_at: read_at, reliability: "SYSTEM_OF_RECORD" },
  };
}
